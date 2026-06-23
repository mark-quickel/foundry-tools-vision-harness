targetScope = 'resourceGroup'

@minLength(1)
@maxLength(64)
@description('Name of the environment used to generate a unique resource token.')
param environmentName string

@minLength(1)
@description('Primary location for all resources.')
param location string = 'eastus'

@description('Name of the existing Azure AI / Cognitive Services resource to use for OCR.')
param existingCognitiveServiceName string

@description('APIM gateway URL including the API path, e.g. https://<apim-name>.azure-api.net/<api-path>')
param apimEndpoint string

@description('App registration client ID that represents the APIM API resource (audience for Bearer tokens).')
param apimAadAppId string

var resourceToken = toLower(uniqueString(subscription().id, resourceGroup().id, environmentName))
var tags = { 'azd-env-name': environmentName }

var appServicePlanName = 'asp-${resourceToken}'
var appServiceName    = 'app-${resourceToken}'

// ── Reference the EXISTING Cognitive Services resource (no key auth) ──────────
// disableLocalAuth must be true on this resource; the App Service MI is the
// only identity that gets data-plane access via the role assignment below.
resource cognitiveService 'Microsoft.CognitiveServices/accounts@2023-05-01' existing = {
  name: existingCognitiveServiceName
}

// ── App Service Plan ──────────────────────────────────────────────────────────
resource appServicePlan 'Microsoft.Web/serverfarms@2022-09-01' = {
  name: appServicePlanName
  location: location
  tags: tags
  sku: { name: 'F1' }
  kind: 'linux'
  properties: { reserved: true }
}

// ── App Service with system-assigned managed identity ─────────────────────────
resource appService 'Microsoft.Web/sites@2022-09-01' = {
  name: appServiceName
  location: location
  tags: union(tags, { 'azd-service-name': 'web' })
  kind: 'app,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: appServicePlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'DOTNETCORE|8.0'
      appSettings: [
        { name: 'APIM_ENDPOINT',   value: apimEndpoint }
        { name: 'APIM_AAD_APP_ID', value: apimAadAppId }
      ]
    }
  }
}

// ── Role Assignment: Cognitive Services User → App Service MI ─────────────────
// No API key is stored or needed; the system-assigned identity is the sole
// credential used to call the Computer Vision Read API (via APIM).
var cognitiveServicesUserRoleId = 'a97b65f3-24c7-4388-baec-2e87135dc908'

resource roleAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(cognitiveService.id, appService.id, cognitiveServicesUserRoleId)
  scope: cognitiveService
  properties: {
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions', cognitiveServicesUserRoleId)
    principalId: appService.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// ── Outputs (picked up by azd) ────────────────────────────────────────────────
output SERVICE_WEB_URI string = 'https://${appService.properties.defaultHostName}'
