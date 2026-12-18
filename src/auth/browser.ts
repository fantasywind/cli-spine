import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

export interface BrowserCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

/** The program that opens `url` on `platform`. Never goes through a shell. */
export const browserCommandFor = (url: string, platform: NodeJS.Platform = process.platform): BrowserCommand => {
  if (platform === 'darwin') return { command: 'open', args: [url], windowsVerbatimArguments: false };
  // Not `cmd /c start`: cmd.exe would parse `&`, `|`, `<`, `>` and `^` in a
  // URL that comes from the server's metadata. rundll32 takes it as one argument.
  if (platform === 'win32') {
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url], windowsVerbatimArguments: false };
  }
  return { command: 'xdg-open', args: [url], windowsVerbatimArguments: false };
};

export interface OpenInBrowserOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
}

const isWebUrl = (url: string): boolean => {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/** Open `url` in the default browser. `false` when it could not be started. */
export const openInBrowser = (url: string, options: OpenInBrowserOptions = {}): Promise<boolean> => {
  if (!isWebUrl(url)) return Promise.resolve(false);
  // The parsed form: percent-encodes spaces, quotes and other characters a launcher could split on.
  const { command, args, windowsVerbatimArguments } = browserCommandFor(new URL(url).href, options.platform);
  const start = options.spawn ?? spawn;
  return new Promise<boolean>((resolve) => {
    try {
      const child = start(command, args, {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
        windowsVerbatimArguments,
      });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
};
