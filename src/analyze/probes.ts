/** Paths with no ordinary use, whatever the server answered. */
const NEVER_NORMAL: [string, RegExp][] = [
  ['secret file', /\/\.(?:env|git\/|aws\/|ssh\/|htpasswd|svn\/)/i],
  ['path traversal', /(?:\.\.|%2e%2e|\.%2e|%2e\.)(?:\/|%2f|%5c|\\)|\/etc\/passwd/i],
  ['known exploit', /\/(?:vendor\/phpunit|boaform|hnap1|cgi-bin\/luci|_ignition\/execute-solution|solr\/admin)|invokefunction|allow_url_include/i],
  ['injection', /union(?:\s|\+|%20|\/\*\*\/)+(?:all(?:\s|\+|%20)+)?select|\$\{jndi:|<script|%3cscript/i],
];

/** Real pages on some sites, so they count only when the server refused or didn't find them. */
const NORMAL_IF_SERVED: [string, RegExp][] = [
  ['admin page', /\/(?:wp-login\.php|xmlrpc\.php|wp-admin|phpmyadmin|pma|administrator|manager\/html|actuator|server-status)(?:[/?]|$)/i],
  ['backup or shell', /\/(?:shell|cmd|c99|r57|alfa|backup|dump|config)\.(?:php\d?|zip|sql|bak|tar\.gz|old)(?:\?|$)/i],
];

/** Names the attack pattern a request matches, or returns undefined. */
export function probeKind(target: string, status: number): string | undefined {
  for (const [kind, pattern] of NEVER_NORMAL) if (pattern.test(target)) return kind;
  if (status >= 400) for (const [kind, pattern] of NORMAL_IF_SERVED) if (pattern.test(target)) return kind;
  return undefined;
}
