# Azure Vision OCR Service – Test Harness

A lightweight ASP.NET Core 8 web application for testing OCR on uploaded images and PDFs via **Azure AI Services (Computer Vision)**. Requests flow through **Azure API Management** using managed identities end-to-end — no API keys are stored anywhere.

---

## Architecture

```
Browser  (drag-drop upload)
  │
  ▼
App Service  (ASP.NET Core 8)
  │  DefaultAzureCredential → AAD Bearer token for APIM app registration
  ▼
API Management  (validates AAD token, acquires own MI token)
  │  APIM system-assigned MI → Bearer token for cognitiveservices.azure.com
  ▼
Azure AI Services  (Computer Vision Read API v3.2)
  │  disableLocalAuth = true — managed identity only, no keys
  ▼
OCR results streamed back via Server-Sent Events
```

**Key properties:**
- No API keys, connection strings, or secrets stored anywhere
- `DefaultAzureCredential` — Visual Studio locally, App Service MI in production
- Real-time per-file progress bars with elapsed timers (SSE)
- Up to 3 files processed in parallel
- JPEG, PNG, BMP, GIF, TIFF, WebP, and PDF supported

---

## Prerequisites

| Tool | Version |
|------|---------|
| [Azure Developer CLI (azd)](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) | ≥ 1.9 |
| [.NET SDK](https://dotnet.microsoft.com/download) | 8.0 |
| Azure subscription | — |
| Azure API Management instance | Standard v2 or higher |
| Azure AI Services resource | Existing, `disableLocalAuth: true` |

---

## Required Azure Configuration

The following must be in place **before** deploying or running locally. None of these are created by `azd up` — they are assumed to pre-exist.

### 1. Azure AI Services resource

- **Kind:** `CognitiveServices` (multi-service) or `ComputerVision`
- **`disableLocalAuth`:** must be `true` (Portal → Resource → Identity → Local authentication → Disabled)
- The Computer Vision **Read API v3.2** must be available in the resource's region

### 2. Azure API Management

Create a backend, API, and policy in your APIM instance:

**Backend** (`<your-backend-id>` or any name):
- URL: `https://<your-ai-services-name>.cognitiveservices.azure.com`
- Protocol: HTTP
- TLS: validate certificate chain and name

**API** (`vision-ocr` or any path):
- Path: `/<your-chosen-path>`
- `subscriptionRequired: false`
- Two operations:
  - `POST /vision/v3.2/read/analyze`
  - `GET /vision/v3.2/read/analyzeResults/{resultId}`

**API inbound policy:**
```xml
<policies>
  <inbound>
    <base />
    <validate-azure-ad-token
        tenant-id="<your-tenant-id>"
        failed-validation-httpcode="401"
        failed-validation-error-message="Unauthorized: valid Azure AD Bearer token required">
      <audiences>
        <audience><your-apim-aad-app-registration-id></audience>
        <audience>api://<your-apim-aad-app-registration-id></audience>
      </audiences>
    </validate-azure-ad-token>
    <set-backend-service backend-id="<your-backend-id>" />
    <authentication-managed-identity
        resource="https://cognitiveservices.azure.com/"
        output-token-variable-name="cv-token" />
    <set-header name="Authorization" exists-action="override">
      <value>@("Bearer " + (string)context.Variables["cv-token"])</value>
    </set-header>
  </inbound>
  <backend><base /></backend>
  <outbound>
    <base />
    <set-header name="Operation-Location" exists-action="override">
      <value>@{
        var h = context.Response.Headers.GetValueOrDefault("Operation-Location", "");
        if (!string.IsNullOrEmpty(h)) {
          return h.Replace(
            "https://<your-ai-services-name>.cognitiveservices.azure.com",
            "https://<your-apim-name>.azure-api.net/<your-api-path>");
        }
        return h;
      }</value>
    </set-header>
  </outbound>
  <on-error><base /></on-error>
</policies>
```

### 3. AAD App Registration (APIM resource)

Create an app registration that represents the APIM API as an AAD resource:

```bash
# Create the app registration
az ad app create --display-name "vision-ocr-apim-api" --sign-in-audience AzureADMyOrg

# Set App ID URI
az ad app update --id <app-id> --identifier-uris "api://<app-id>"

# Create a service principal
az ad sp create --id <app-id>

# Add a delegated scope so Visual Studio credential works without consent prompts
# (use Azure Portal: App Registration → Expose an API → Add scope: access_as_user)

# Pre-authorize Visual Studio (client ID: 04f0c124-f2bc-4f59-8241-bf6df9866bbd)
# (use Azure Portal: App Registration → Expose an API → Add a client application)
```

### 4. Role Assignments

| Identity | Role | Scope |
|---|---|---|
| APIM system-assigned MI | `Cognitive Services User` | Azure AI Services resource |
| App Service system-assigned MI | `VisionOCRCaller` (app role on AAD app reg) | AAD app registration SP |
| Developer user account | `VisionOCRCaller` (app role on AAD app reg) | AAD app registration SP |

---

## Deploy to Azure

```bash
# 1. Authenticate
azd auth login --tenant-id <your-tenant-id>

# 2. Create environment
azd env new <env-name>
azd env set AZURE_LOCATION <region>
azd env set AZURE_RESOURCE_GROUP <existing-resource-group>
azd env set EXISTING_COGNITIVE_SERVICE_NAME <ai-services-resource-name>
azd env set APIM_ENDPOINT https://<apim-name>.azure-api.net/<api-path>
azd env set APIM_AAD_APP_ID <your-apim-aad-app-registration-id>

# 3. Provision + deploy
azd up
```

After deployment, assign the **`Cognitive Services User`** role to the App Service's system-assigned managed identity on the Azure AI Services resource.

---

## Local Development

```bash
cd src
dotnet run --launch-profile http
# → http://localhost:5000
```

Fill in the three placeholders in `src/Properties/launchSettings.json` before running:

| Variable | Value |
|---|---|
| `APIM_ENDPOINT` | `https://<your-apim-name>.azure-api.net/<your-api-path>` |
| `APIM_AAD_APP_ID` | Client ID of the AAD app registration created in step 3 above |
| `AZURE_TENANT_ID` | Your Azure AD tenant ID |

### Authentication — no Azure CLI required

`DefaultAzureCredential` resolves credentials in order and stops at the first success. For local development the chain is effectively:

```
1. EnvironmentCredential      — AZURE_CLIENT_ID + AZURE_CLIENT_SECRET env vars (CI/CD)
2. VisualStudioCredential     — VS sign-in (Tools → Options → Azure Service Authentication)
3. VisualStudioCodeCredential — VS Code Azure Account extension
4. AzureCliCredential         — az login  (fallback if not using VS/VSCode)
5. AzurePowerShellCredential  — Connect-AzAccount
6. AzureDeveloperCliCredential— azd auth login
```

**If you are signed into Visual Studio, no other tooling is needed.** The CLI is only used as a fallback.

If you belong to multiple Azure AD tenants (common at Microsoft), set `AZURE_TENANT_ID` in `launchSettings.json` to the tenant that owns the APIM instance. This forces every credential in the chain to acquire tokens for the correct tenant.

### What your account needs

Your developer identity (the account signed into VS/CLI/etc.) needs:

- **`VisionOCRCaller` app role** on the AAD app registration (step 3 in Azure Configuration) — this allows your identity to get a Bearer token accepted by APIM
- No direct access to Azure AI Services is needed — APIM's managed identity handles that leg

### Diagnostic endpoint

In Development mode, `GET /diag/token` decodes and returns the claims of both the APIM-audience token and the Cognitive Services token. Useful for debugging tenant/audience mismatches.

---

## Project Structure

```
├── azure.yaml                        # azd root config
├── infra/
│   ├── main.bicep                    # App Service Plan + App Service + RBAC
│   └── main.parameters.json          # Parameter bindings from azd env vars
└── src/
    ├── VisionOcrHarness.csproj       # .NET 8 web project
    ├── Program.cs                    # Minimal API: static files, SSE endpoint, diag
    ├── Services/
    │   └── VisionOcrService.cs       # APIM calls, DefaultAzureCredential, SemaphoreSlim(3)
    └── wwwroot/
        ├── index.html                # Two-pane UI
        ├── css/style.css             # Azure-themed styles
        └── js/app.js                 # Drag-drop, SSE parsing, progress + result rendering
```

---

## Supported File Types

| Type | Notes |
|------|-------|
| JPEG, PNG, BMP, GIF, TIFF, WebP | Images up to 50 MB |
| PDF | Multi-page; each page extracted with separators. Up to 2,000 pages. |

---

## Security Notes

- **No API keys** — `disableLocalAuth: true` on the AI Services resource enforces this at the platform level
- **No secrets in config** — all environment values are non-secret IDs and endpoints
- **APIM as enforcement boundary** — JWT validation happens at APIM; downstream CV only accepts APIM's MI token
- **`/diag/token`** — only available when `ASPNETCORE_ENVIRONMENT=Development`; never exposed in production


---

## Features

- **Drag-and-drop upload** — JPEG, PNG, BMP, GIF, TIFF, WebP, and PDF
- **Real-time progress bars** — animated fill with percentage and live elapsed timer per file
- **Parallel processing** — up to 3 files processed simultaneously via `SemaphoreSlim(3)`
- **Server-Sent Events (SSE)** — streaming progress from server to browser with no polling
- **Zero-secret auth** — `DefaultAzureCredential` + system-assigned managed identity; `disableLocalAuth: true` on the Cognitive Services resource
- **One-command deploy** — full infrastructure + app via `azd up`

---

## Prerequisites

| Tool | Version |
|------|---------|
| [Azure Developer CLI (azd)](https://learn.microsoft.com/azure/developer/azure-developer-cli/install-azd) | ≥ 1.9 |
| [.NET SDK](https://dotnet.microsoft.com/download) | 8.0 |
| Azure subscription | — |

---

## Quick Start

### 1. Clone / open the repo

```bash
cd foundry-tools-vision-harness
```

### 2. Log in

```bash
azd auth login
az login   # only needed if azd doesn't pick up your subscription automatically
```

### 3. Initialize the azd environment

```bash
azd env new <your-env-name>
# e.g. azd env new vision-ocr-dev
```

### 4. Choose a region

```bash
azd env set AZURE_LOCATION eastus
# Use a region that has Computer Vision: eastus, westus2, westeurope, etc.
```

### 5. Provision infrastructure + deploy app

```bash
azd up
```

This single command will:
1. Create a resource group `rg-<env>-<token>`
2. Provision Azure App Service Plan (B2, Linux)
3. Provision Azure Computer Vision (S1) with local auth **disabled**
4. Create the App Service with a system-assigned managed identity
5. Assign the **Cognitive Services User** RBAC role to the identity
6. Build and deploy the .NET app via Oryx

When complete, `azd` prints the app URL.

---

## Subsequent deployments (code changes only)

```bash
azd deploy
```

---

## Teardown

```bash
azd down --purge
```

---

## Project Structure

```
foundry-tools-vision-harness/
├── azure.yaml                        # azd root config
├── infra/
│   ├── main.bicep                    # All Azure resources (App Service, Cognitive Services, RBAC)
│   └── main.parameters.json          # Parameter file (populated from azd env)
└── src/
    ├── VisionOcrHarness.csproj       # .NET 8 web project
    ├── Program.cs                    # Minimal API: static files + SSE /api/analyze endpoint
    ├── Services/
    │   └── VisionOcrService.cs       # CV Read API v3.2, DefaultAzureCredential, SemaphoreSlim
    └── wwwroot/
        ├── index.html                # Two-pane UI
        ├── css/style.css             # Azure-branded styles
        └── js/app.js                 # Drag-drop, SSE parsing, progress + result rendering
```


