import { release } from 'node:os';

// Decide before touching the artifact manifest. A missing file, failed verification
// or loader error on a supported host must never select another storage engine.
export function unsupportedHost() {
  const { platform, arch } = process;
  if (platform === 'win32') return 'Native libSQL on Windows requires Linux Node.js inside WSL2. Use engine "sqlite" locally';
  if (platform === 'darwin' && arch === 'arm64') {
    // macOS 14 (the deployment target) ships Darwin 23.
    return parseInt(release(), 10) < 23 ? 'The libSQL addon requires macOS 14 or later' : null;
  }
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    const version = process.report.getReport().header.glibcVersionRuntime ?? '';
    const [major, minor] = version.split('.').map(Number);
    if (major > 2 || (major === 2 && minor >= 34)) return null;
    return 'The libSQL addon requires glibc 2.34+ on Linux. Use engine "sqlite" or provide your own build';
  }
  return `No @mosetta/sql native build for ${platform}-${arch}. Use engine "sqlite" or provide binary and sha256`;
}
