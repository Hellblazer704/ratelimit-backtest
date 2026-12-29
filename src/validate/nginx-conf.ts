import type { Policy } from '../policy.js';

export type NginxPolicy = Extract<Policy, { kind: 'nginx' }>;

/**
 * One zone and location per policy. Policies that delay run in nginx's own
 * dry-run mode when `dryRunDelays` is set: the accounting is the same code,
 * but the response isn't held back, which a stopped clock would do forever.
 */
export function nginxConf(policies: readonly NginxPolicy[], options: { port: number; dir: string; dryRunDelays: boolean; extraHttp?: string }): string {
  const zones = policies.map((p, i) => `  limit_req_zone $arg_k zone=z${i}:10m rate=${p.rate}r/${p.per};`);
  const locations = policies.map((p, i) => {
    const burst = p.burst > 0 ? ` burst=${p.burst}` : '';
    const delay = p.delay === Infinity ? ' nodelay' : p.delay > 0 ? ` delay=${p.delay}` : '';
    const dryRun = options.dryRunDelays && canDelay(p) ? ' limit_req_dry_run on;' : '';
    // "return" would answer before limit_req runs, so a content handler is used.
    return `    location = /c${i} { limit_req zone=z${i}${burst}${delay};${dryRun} empty_gif; }`;
  });
  return `daemon off;
worker_processes 1;
pid /tmp/nginx.pid;
error_log ${options.dir}/error.log info;
events { worker_connections 1000; }
http {
  log_format verify '$arg_n $limit_req_status $msec $request_time $arg_k';
  access_log ${options.dir}/access.log verify;
  limit_req_status 429;
  limit_req_log_level info;
  # Virtual time jumps, so connections must not time out.
  keepalive_time 1000d;
  keepalive_timeout 1000d;
  keepalive_requests 100000000;
  client_header_timeout 1000d;
  send_timeout 1000d;
${zones.join('\n')}
${options.extraHttp ?? ''}  server {
    listen ${options.port} backlog=4096;
    add_header X-Limit $limit_req_status always;
${locations.join('\n')}
  }
}
`;
}

export const canDelay = (p: NginxPolicy): boolean => p.burst > 0 && p.delay < p.burst;
