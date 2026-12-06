using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace LocalAgentX.Installer.Services;

// Spawns `node scripts/install-common.mjs --ipc` and parses its JSONL stream
// into typed ProgressEvent callbacks. The Avalonia UI binds to those events
// to drive its step list and log view.
public class InstallProcess
{
    public event Action<ProgressEvent>? OnEvent;
    public event Action<int>? OnExit;

    // The run whose events are delivered. Cancel clears it, and a new Start
    // replaces it, so output or an exit that arrives late from a killed run
    // (Kill does not wait for the process to end) is dropped instead of
    // landing on the run that followed it.
    private Process? _proc;

    public void Start(string repoRoot, string? installedCommit = null, bool installOllama = false, bool installOllamaMemoryModel = false, bool enableManualReports = false)
    {
        var psi = new ProcessStartInfo
        {
            FileName = "node",
            WorkingDirectory = repoRoot,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            // Node writes its JSONL + forwarded child output (npm/ollama progress
            // bars use █ ▒ block glyphs) as UTF-8. Without these, .NET decodes the
            // streams with the console's ANSI codepage (CP1252 on Windows), turning
            // every multi-byte char into mojibake (█ → "â–ˆ") in the details view.
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add(Path.Combine(repoRoot, "scripts", "install-common.mjs"));
        psi.ArgumentList.Add("--ipc");

        // Standalone installs: SourceDownloader resolved the source ref to an
        // immutable commit sha and downloaded that exact archive. Forward it
        // so install-common.mjs can seed ~/.lax/installed-source.json (the
        // rolling-update baseline) with the commit actually installed.
        // Developer-clone installs pass null — git is their source of truth.
        if (!string.IsNullOrEmpty(installedCommit))
            psi.Environment["LAX_INSTALLED_COMMIT"] = installedCommit;

        // Independent opt-ins from the Welcome screen. Installing the runtime
        // never implies downloading a model; every model acquisition is explicit.
        psi.Environment["LAX_INSTALL_OLLAMA"] = installOllama ? "1" : "0";
        psi.Environment["LAX_INSTALL_OLLAMA_MEMORY_MODEL"] = installOllamaMemoryModel ? "1" : "0";
        psi.Environment["LAX_INSTALL_MANUAL_REPORTS"] = enableManualReports ? "1" : "0";

        // The shell network cage step installs a helper machine-wide; it must
        // carry this installer's own publisher signature (provision.ps1
        // -SignerLike), so the step is told where this executable is.
        if (!string.IsNullOrEmpty(Environment.ProcessPath))
            psi.Environment["LAX_INSTALLER_EXE"] = Environment.ProcessPath;

        var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        _proc = proc;
        proc.OutputDataReceived += (_, e) =>
        {
            if (!ReferenceEquals(_proc, proc) || string.IsNullOrWhiteSpace(e.Data)) return;
            try
            {
                var evt = JsonSerializer.Deserialize<ProgressEvent>(e.Data);
                if (evt != null && !string.IsNullOrEmpty(evt.Type))
                {
                    OnEvent?.Invoke(evt);
                    return;
                }
            }
            catch
            {
                // Non-JSON line on stdout — surface as a raw log line so the
                // UI's details view still shows what the process emitted.
            }
            OnEvent?.Invoke(new ProgressEvent { Type = "log", Level = "info", Line = e.Data });
        };
        proc.ErrorDataReceived += (_, e) =>
        {
            if (!ReferenceEquals(_proc, proc) || string.IsNullOrWhiteSpace(e.Data)) return;
            OnEvent?.Invoke(new ProgressEvent { Type = "log", Level = "warn", Line = e.Data });
        };
        proc.Exited += (_, _) =>
        {
            if (ReferenceEquals(_proc, proc)) OnExit?.Invoke(proc.ExitCode);
        };

        proc.Start();
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();
    }

    public void Cancel()
    {
        var proc = _proc;
        _proc = null;
        try { proc?.Kill(entireProcessTree: true); } catch { /* already exited */ }
    }
}
