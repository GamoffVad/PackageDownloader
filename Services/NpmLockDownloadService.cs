using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;

namespace PackageDownloader.Services;

/// <summary>Запускает загрузку точных версий из lock-файла с проверкой integrity.</summary>
public sealed class NpmLockDownloadService
{
    public async Task<int> DownloadAsync(
        string lockFile, string outputDir, string registryUrl,
        IProgress<string> progress, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!File.Exists(lockFile)) throw new FileNotFoundException("Lock-файл не найден.", lockFile);
        if (!Uri.TryCreate(registryUrl, UriKind.Absolute, out var registry) ||
            registry.Scheme is not ("http" or "https"))
            throw new ArgumentException("Укажите корректный HTTP/HTTPS-адрес npm-реестра в настройках.");

        var script = Path.Combine(AppContext.BaseDirectory, "Tools", "download-npm-lock.mjs");
        if (!File.Exists(script))
            throw new FileNotFoundException("Утилита Tools/download-npm-lock.mjs не найдена рядом с программой.", script);

        var startInfo = new ProcessStartInfo
        {
            FileName = NodeRuntime.ExecutablePath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        // ArgumentList сохраняет пробелы и спецсимволы в путях без командной оболочки.
        foreach (var argument in new[] { script, Path.GetFullPath(lockFile),
                     Path.GetFullPath(outputDir), "--registry", registryUrl })
            startInfo.ArgumentList.Add(argument);

        using var process = new Process { StartInfo = startInfo };
        try { process.Start(); }
        catch (Win32Exception ex)
        {
            throw new InvalidOperationException("Не удалось запустить Node.js. Установите Node.js 18 или новее и перезапустите программу.", ex);
        }
        ChildProcessGuard.Register(process);

        var stdout = ForwardAsync(process.StandardOutput, progress);
        var stderr = ForwardAsync(process.StandardError, progress);
        using var cancellation = ct.Register(() => Kill(process));
        try
        {
            await process.WaitForExitAsync(ct);
            await Task.WhenAll(stdout, stderr);
            ct.ThrowIfCancellationRequested();
            return process.ExitCode;
        }
        finally
        {
            Kill(process);
            // Дожидаемся EOF: после отмены в интерфейс не придут логи старой загрузки.
            await process.WaitForExitAsync();
            await Task.WhenAll(stdout, stderr);
        }
    }

    private static async Task ForwardAsync(StreamReader reader, IProgress<string> progress)
    {
        while (await reader.ReadLineAsync() is { } line)
            progress.Report(line);
    }

    private static void Kill(Process process)
    {
        try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        catch (InvalidOperationException) { /* процесс уже завершился */ }
        catch (Win32Exception) { /* процесс завершился между проверкой и Kill */ }
    }
}
