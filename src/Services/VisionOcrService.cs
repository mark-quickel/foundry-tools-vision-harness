using System.Text;
using System.Text.Json;
using Azure.Core;

namespace VisionOcrHarness.Services;

// ── Authentication model ──────────────────────────────────────────────────────
// Full chain (local dev and deployed):
//
//   App (DefaultAzureCredential)
//     ├─ Local:    VisualStudioCredential  → AAD Bearer token for api://{your-apim-aad-app-id}
//     └─ Deployed: App Service MI          → AAD Bearer token for api://{your-apim-aad-app-id}
//       ↓  Authorization: Bearer <token>
//   APIM
//     ├─ validate-azure-ad-token: verifies issuer + audience
//     └─ authentication-managed-identity: acquires MI token for cognitiveservices.azure.com
//       ↓  Authorization: Bearer <MI-token>
//   Azure AI Services
//     └─ disableLocalAuth=true — only MI token accepted, no keys anywhere
// ─────────────────────────────────────────────────────────────────────────────

public sealed class VisionOcrService
{
    private readonly IHttpClientFactory _httpClientFactory;
    private readonly TokenCredential _credential;
    private readonly string _apimEndpoint;

    // Audience = App ID URI of the vision-ocr-apim-api app registration.
    // DefaultAzureCredential uses this to request the correct token regardless
    // of which credential source resolves (VS, AzureCLI, ManagedIdentity, etc.)
    private readonly TokenRequestContext _apimTokenContext;

    private readonly SemaphoreSlim _semaphore = new(3, 3);

    public VisionOcrService(
        IHttpClientFactory httpClientFactory,
        TokenCredential credential,
        IConfiguration configuration)
    {
        _httpClientFactory = httpClientFactory;
        _credential        = credential;

        _apimEndpoint = (configuration["APIM_ENDPOINT"]
            ?? throw new InvalidOperationException("APIM_ENDPOINT is not configured."))
            .TrimEnd('/');

        var apimAppId = configuration["APIM_AAD_APP_ID"]
            ?? throw new InvalidOperationException("APIM_AAD_APP_ID is not configured.");

        // Request a token scoped to the APIM app registration.
        // APIM's validate-azure-ad-token policy checks this audience.
        _apimTokenContext = new TokenRequestContext([$"api://{apimAppId}/.default"]);
    }

    // Public entry point

    public async Task ProcessFilesAsync(
        List<(string Name, byte[] Content, string ContentType)> files,
        HttpResponse response,
        CancellationToken ct)
    {
        var tasks = files.Select(f => ProcessSingleFileAsync(f.Name, f.Content, f.ContentType, response, ct));
        await Task.WhenAll(tasks);

        await EmitEventAsync(response, new { type = "complete" }, ct);
        await response.Body.FlushAsync(ct);
    }

    // Per-file processing

    private async Task ProcessSingleFileAsync(
        string name,
        byte[] content,
        string contentType,
        HttpResponse response,
        CancellationToken ct)
    {
        await _semaphore.WaitAsync(ct);
        try
        {
            var start = DateTimeOffset.UtcNow;
            await EmitProgressAsync(response, name, 5, 0.0, ct);

            // Acquire token for APIM. DefaultAzureCredential resolves to:
            //   - VisualStudioCredential when running locally
            //   - ManagedIdentityCredential when running in App Service
            // GetTokenAsync is cache-aware — only hits AAD when the token is near expiry.
            var token = await _credential.GetTokenAsync(_apimTokenContext, ct);

            var http = _httpClientFactory.CreateClient("vision");

            using var submitReq = new HttpRequestMessage(
                HttpMethod.Post,
                $"{_apimEndpoint}/vision/v3.2/read/analyze");

            submitReq.Headers.Authorization =
                new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token.Token);

            var mime = contentType.Equals("application/pdf", StringComparison.OrdinalIgnoreCase)
                ? "application/pdf"
                : "application/octet-stream";

            submitReq.Content = new ByteArrayContent(content);
            submitReq.Content.Headers.ContentType =
                new System.Net.Http.Headers.MediaTypeHeaderValue(mime);

            using var submitResp = await http.SendAsync(submitReq, ct);

            if (!submitResp.IsSuccessStatusCode)
            {
                var body = await submitResp.Content.ReadAsStringAsync(ct);
                await EmitErrorAsync(response, name,
                    $"Submission failed (HTTP {(int)submitResp.StatusCode}): {TruncateError(body)}",
                    Elapsed(start), ct);
                return;
            }

            if (!submitResp.Headers.TryGetValues("Operation-Location", out var locationValues))
            {
                await EmitErrorAsync(response, name,
                    "No Operation-Location header returned from APIM.", Elapsed(start), ct);
                return;
            }

            // APIM outbound policy has already rewritten Operation-Location to
            // point at https://{apim-instance}.azure-api.net/vision-ocr/... so
            // polling continues through APIM with the same subscription key.
            var operationLocation = locationValues.First();
            await EmitProgressAsync(response, name, 20, Elapsed(start), ct);

            const int maxPolls       = 60;
            const int pollIntervalMs = 1000;

            for (int poll = 1; poll <= maxPolls; poll++)
            {
                await Task.Delay(pollIntervalMs, ct);

                using var pollReq = new HttpRequestMessage(HttpMethod.Get, operationLocation);
                var pollToken = await _credential.GetTokenAsync(_apimTokenContext, ct);
                pollReq.Headers.Authorization =
                    new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", pollToken.Token);

                using var pollResp = await http.SendAsync(pollReq, ct);
                var json = await pollResp.Content.ReadAsStringAsync(ct);

                using var doc = JsonDocument.Parse(json);
                var status  = doc.RootElement.GetProperty("status").GetString() ?? "";
                var elapsed = Elapsed(start);

                switch (status)
                {
                    case "succeeded":
                        await EmitProgressAsync(response, name, 100, elapsed, ct);
                        var text = ExtractText(doc.RootElement);
                        await EmitEventAsync(response,
                            new { type = "result", file = name, text, elapsed }, ct);
                        return;

                    case "failed":
                        await EmitErrorAsync(response, name, "OCR processing failed.", elapsed, ct);
                        return;

                    default:
                        var progress = (int)Math.Round(Math.Min(95.0, 20 + (poll / (double)maxPolls) * 75));
                        await EmitProgressAsync(response, name, progress, elapsed, ct);
                        break;
                }
            }

            await EmitErrorAsync(response, name,
                "Timeout: OCR did not complete within 60 seconds.", Elapsed(start), ct);
        }
        catch (OperationCanceledException) { /* client disconnected */ }
        catch (Exception ex)
        {
            try { await EmitErrorAsync(response, name, ex.Message, 0, ct); }
            catch { /* response may already be closed */ }
        }
        finally
        {
            _semaphore.Release();
        }
    }

    private static string ExtractText(JsonElement root)
    {
        var sb = new StringBuilder();

        if (!root.TryGetProperty("analyzeResult", out var analyzeResult)) return "(no result)";
        if (!analyzeResult.TryGetProperty("readResults", out var readResults)) return "(no text found)";

        var pages = readResults.EnumerateArray().ToList();

        for (int i = 0; i < pages.Count; i++)
        {
            if (pages.Count > 1)
                sb.AppendLine($"── Page {i + 1} ──────────────────────────────────");

            if (pages[i].TryGetProperty("lines", out var lines))
            {
                foreach (var line in lines.EnumerateArray())
                {
                    if (line.TryGetProperty("text", out var text))
                        sb.AppendLine(text.GetString());
                }
            }

            if (pages.Count > 1 && i < pages.Count - 1)
                sb.AppendLine();
        }

        var result = sb.ToString().Trim();
        return result.Length > 0 ? result : "(no text found)";
    }

    private static Task EmitProgressAsync(
        HttpResponse r, string file, int progress, double elapsed, CancellationToken ct) =>
        EmitEventAsync(r, new { type = "progress", file, progress, elapsed }, ct);

    private static Task EmitErrorAsync(
        HttpResponse r, string file, string error, double elapsed, CancellationToken ct) =>
        EmitEventAsync(r, new { type = "error", file, error, elapsed }, ct);

    private static async Task EmitEventAsync(HttpResponse response, object payload, CancellationToken ct)
    {
        var line = $"data: {JsonSerializer.Serialize(payload)}\n\n";
        await response.WriteAsync(line, ct);
        await response.Body.FlushAsync(ct);
    }

    private static double Elapsed(DateTimeOffset start) =>
        Math.Round((DateTimeOffset.UtcNow - start).TotalSeconds, 2);

    private static string TruncateError(string s) =>
        s.Length > 300 ? s[..300] + "…" : s;
}
