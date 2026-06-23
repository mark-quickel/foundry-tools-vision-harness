using Azure.Core;
using Azure.Identity;
using VisionOcrHarness.Services;

var builder = WebApplication.CreateBuilder(args);

// TokenCredential is used by VisionOcrService to authenticate to APIM:
//   - Locally:   VisualStudioCredential (VS → Tools > Options > Azure Service Auth)
//   - Deployed:  ManagedIdentityCredential (App Service system-assigned MI)
// Both produce a Bearer token for api://{your-apim-aad-app-id}
// which APIM's validate-azure-ad-token policy accepts.
builder.Services.AddSingleton<TokenCredential>(_ =>
    new DefaultAzureCredential(new DefaultAzureCredentialOptions
    {
        ExcludeInteractiveBrowserCredential = true,
    }));

builder.Services.AddHttpClient("vision", client =>
{
    client.Timeout = TimeSpan.FromSeconds(120);
});

builder.Services.AddSingleton<VisionOcrService>();

var app = builder.Build();

app.UseStaticFiles();
app.UseDefaultFiles();

// Health check for App Service
app.MapGet("/health", () => Results.Ok(new { status = "healthy", utc = DateTime.UtcNow }));

// ── Credential diagnostic — only available in Development environment.
// Exposes which identity DefaultAzureCredential resolved to for troubleshooting.
if (app.Environment.IsDevelopment())
{
    app.MapGet("/diag/token", async (TokenCredential credential, IConfiguration config) =>
    {
        static object DecodeToken(string raw)
        {
            var parts  = raw.Split('.');
            var padded = parts[1].Replace('-', '+').Replace('_', '/');
            padded += new string('=', (4 - padded.Length % 4) % 4);
            var json   = System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(padded));
            using var doc = System.Text.Json.JsonDocument.Parse(json);
            var c = doc.RootElement;
            return new
            {
                aud     = c.TryGetProperty("aud",         out var aud) ? aud.GetString()  : null,
                tid     = c.TryGetProperty("tid",         out var tid) ? tid.GetString()  : null,
                iss     = c.TryGetProperty("iss",         out var iss) ? iss.GetString()  : null,
                upn     = c.TryGetProperty("upn",         out var upn) ? upn.GetString()  : null,
                appid   = c.TryGetProperty("appid",       out var app) ? app.GetString()  : null,
                roles   = c.TryGetProperty("roles",       out var rol) ? rol.ToString()   : null,
                scp     = c.TryGetProperty("scp",         out var scp) ? scp.GetString()  : null,
                exp_utc = c.TryGetProperty("exp",         out var exp)
                              ? DateTimeOffset.FromUnixTimeSeconds(exp.GetInt64()).ToString("u") : null,
            };
        }

        try
        {
            var apimAppId = config["APIM_AAD_APP_ID"] ?? "(not set)";

            // Token 1: what the app sends to APIM
            AccessToken apimToken;
            object? apimClaims = null;
            string? apimError  = null;
            try
            {
                apimToken  = await credential.GetTokenAsync(
                    new TokenRequestContext([$"api://{apimAppId}/.default"]), default);
                apimClaims = DecodeToken(apimToken.Token);
            }
            catch (Exception ex) { apimError = ex.Message; }

            // Token 2: cognitiveservices (reference — the old direct path)
            object? cvClaims = null;
            string? cvError  = null;
            try
            {
                var cvToken = await credential.GetTokenAsync(
                    new TokenRequestContext(["https://cognitiveservices.azure.com/.default"]), default);
                cvClaims = DecodeToken(cvToken.Token);
            }
            catch (Exception ex) { cvError = ex.Message; }

            return Results.Ok(new
            {
                apim_audience = $"api://{apimAppId}",
                apim_token    = apimClaims,
                apim_error    = apimError,
                cv_token      = cvClaims,
                cv_error      = cvError,
            });
        }
        catch (Exception ex)
        {
            return Results.Problem(ex.Message, statusCode: 500);
        }
    });
}

// Redirect bare root to index
app.MapGet("/", () => Results.Redirect("/index.html"));

// SSE analysis endpoint
app.MapPost("/api/analyze", async (HttpRequest request, HttpResponse response, VisionOcrService ocrService) =>
{
    if (!request.HasFormContentType)
    {
        response.StatusCode = 415;
        return;
    }

    var form = await request.ReadFormAsync();

    if (form.Files.Count == 0)
    {
        response.StatusCode = 400;
        await response.WriteAsync("{\"error\":\"No files uploaded\"}");
        return;
    }

    var fileData = new List<(string Name, byte[] Content, string ContentType)>();
    foreach (var file in form.Files)
    {
        using var ms = new MemoryStream();
        await file.CopyToAsync(ms);
        fileData.Add((file.FileName, ms.ToArray(), file.ContentType ?? "application/octet-stream"));
    }

    response.Headers.ContentType  = "text/event-stream; charset=utf-8";
    response.Headers.CacheControl  = "no-cache, no-store";
    response.Headers.Connection    = "keep-alive";
    response.Headers.Append("X-Accel-Buffering", "no");

    await ocrService.ProcessFilesAsync(fileData, response, request.HttpContext.RequestAborted);
});

app.Run();
