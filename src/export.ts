import { UsageError } from './errors.js';
import { formatPolicy, type Policy } from './policy.js';

export interface NginxParts {
  /** For the http block. */
  http: string;
  /** For a server or location block. */
  location: string;
}

/** Writes a policy and key as nginx directives, or explains why nginx can't express them. */
export function nginxParts(policy: Policy, keyName: string): NginxParts {
  if (policy.kind !== 'nginx') {
    throw new UsageError(`only nginx: policies can be written as nginx configuration, and this one is ${formatPolicy(policy)}`);
  }
  const maps: string[] = [];
  const key = keyName.split('+').map((part) => variable(part, maps)).join('');
  const burst = policy.burst > 0 ? ` burst=${policy.burst}` : '';
  const delay = policy.delay === Infinity ? ' nodelay' : policy.delay > 0 ? ` delay=${policy.delay}` : '';
  return {
    http: `${maps.join('')}limit_req_zone ${key} zone=backtested:10m rate=${policy.rate}r/${policy.per};\n`,
    location: `limit_req zone=backtested${burst}${delay};\nlimit_req_status 429;\n`,
  };
}

export function nginxSnippet(policy: Policy, keyName: string): string {
  const { http, location } = nginxParts(policy, keyName);
  return `# ${formatPolicy(policy)} by ${keyName}, from ratelimit-backtest

# In the http block. A 10m zone holds roughly 80,000 addresses; longer keys need more.
${http}
# In the server or location block.
${location}# Logs what would be blocked without blocking it. Remove once the log looks right.
limit_req_dry_run on;
`;
}

const VARIABLES: Record<string, string> = {
  ip: '$binary_remote_addr',
  ua: '$http_user_agent',
  user: '$remote_user',
  method: '$request_method',
  path: '$uri',
};

function variable(part: string, maps: string[]): string {
  if (Object.hasOwn(VARIABLES, part)) return VARIABLES[part]!;
  if (part === 'net') {
    maps.push(`# The /24 of an IPv4 address. IPv6 addresses are limited one by one, not by /64.
map $remote_addr $backtested_net {
    "~^(?<net24>\\d+\\.\\d+\\.\\d+)\\.\\d+$" $net24;
    default $remote_addr;
}
`);
    return '$backtested_net';
  }
  const query = /^query:(\w+)$/.exec(part);
  if (query) return `$arg_${query[1]}`;
  throw new UsageError(`key "${part}" has no nginx variable; write the limit_req_zone line by hand`);
}
