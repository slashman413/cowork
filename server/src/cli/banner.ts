export const COWORK_GITHUB_REPO_URL = 'https://github.com/slashman413/cowork';

export interface StartupBannerOptions {
  host: string;
  port: number;
  tls?: boolean;
  trustedDomain?: string | null;
}

/**
 * Formats the CLI startup banner printed when the Cowork MCP server starts listening.
 */
export function formatStartupBanner(opts: StartupBannerOptions): string[] {
  const lines = [
    '=========================================',
    ' Multi-Agent Cowork MCP Server Started',
  ];
  if (opts.trustedDomain) {
    lines.push(
      ` Trusted HTTPS : https://${opts.trustedDomain}:${opts.port}/`,
      ` Local HTTP    : http://localhost:${opts.port}/`,
      ` MCP Endpoint  : https://${opts.trustedDomain}:${opts.port}/mcp`,
      ` SSE Stream    : https://${opts.trustedDomain}:${opts.port}/api/events`,
    );
  } else {
    const scheme = opts.tls ? 'https' : 'http';
    lines.push(
      ` HTTP API: ${scheme}://${opts.host}:${opts.port}/api`,
      ` MCP Endpoint: ${scheme}://${opts.host}:${opts.port}/mcp`,
      ` SSE Stream: ${scheme}://${opts.host}:${opts.port}/api/events`,
    );
  }
  lines.push(
    ` ★ Star on GitHub: ${COWORK_GITHUB_REPO_URL}`,
    '=========================================',
  );
  return lines;
}
