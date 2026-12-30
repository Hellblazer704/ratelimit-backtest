"""What logging a request when it ends costs a backtest.

Sends generated traffic with slow responses to a stock nginx whose limit runs in dry-run mode, so
nginx itself records which requests it would have blocked. Then backtests the same traffic from
three logs of it: combined, JSON with the end time, and JSON with the start time worked out.

Needs nginx with the realip module, Python 3 and a built copy of this project. Takes about a minute.
    python3 studies/slow-responses.py
"""
import asyncio
import collections
import json
import pathlib
import random
import subprocess
import tempfile
import time

SECONDS = 50
CLI = pathlib.Path(__file__).resolve().parent.parent / 'dist/src/cli.js'
SERVERS = [
    # port, nginx rate, limit_req options, the same limit as a policy
    (18101, '5r/s', 'burst=10 nodelay', 'nginx:rate=5r/s,burst=10,nodelay'),
    (18102, '2r/s', 'burst=20 nodelay', 'nginx:rate=2r/s,burst=20,nodelay'),
    (18103, '60r/m', 'burst=30', 'nginx:rate=60r/m,burst=30'),
]
# Size in KB of each file. The last two are sent at 100 KB/s, so they take a while.
FILES = {'f2': 2, 'f20': 20, 'f60': 60, 'f200': 200}


def config(root: pathlib.Path) -> str:
    zones = ''.join(f'limit_req_zone $binary_remote_addr zone=z{port}:20m rate={rate};\n' for port, rate, _, _ in SERVERS)
    servers = ''.join(f'''
server {{
  listen 127.0.0.1:{port} backlog=4096;
  root {root}/www;
  limit_req zone=z{port} {options};
  limit_req_dry_run on;
  access_log {root}/{port}.truth truth;
  access_log {root}/{port}.log combined;
  access_log {root}/{port}.json js;
  location /f60 {{ limit_rate 100k; }}
  location /f200 {{ limit_rate 100k; }}
}}''' for port, _, options, _ in SERVERS)
    return f'''
daemon off; worker_processes 2; pid {root}/nginx.pid; error_log {root}/error.log crit;
events {{ worker_connections 4096; }}
http {{
log_format truth '$remote_addr $limit_req_status $request_time';
log_format js escape=json '{{"msec":"$msec","request_time":"$request_time","remote_addr":"$remote_addr","status":"$status"}}';
set_real_ip_from 127.0.0.1; real_ip_header X-Real-IP;
client_body_temp_path {root}/t1; proxy_temp_path {root}/t2; fastcgi_temp_path {root}/t3; uwsgi_temp_path {root}/t4; scgi_temp_path {root}/t5;
{zones}{servers}
}}'''


async def get(port: int, ip: str, path: str) -> None:
    reader, writer = await asyncio.open_connection('127.0.0.1', port)
    writer.write(f'GET /{path} HTTP/1.1\r\nHost: x\r\nX-Real-IP: {ip}\r\nConnection: close\r\n\r\n'.encode())
    while await reader.read(65536):
        pass
    writer.close()


async def browser(port: int, ip: str, rng: random.Random, end: float) -> None:
    """Loads pages: one request, then 3 to 25 more over at most 6 connections."""
    await asyncio.sleep(rng.random() * 10)
    while time.time() < end:
        await get(port, ip, 'f20')
        connections = asyncio.Semaphore(6)

        async def part(name: str) -> None:
            async with connections:
                await get(port, ip, name)

        await asyncio.gather(*(part(rng.choice(['f2', 'f2', 'f20', 'f60'])) for _ in range(rng.randint(3, 25))))
        await asyncio.sleep(rng.expovariate(1 / 8))


async def poller(port: int, ip: str, rng: random.Random, end: float) -> None:
    pause = rng.choice([0.5, 1, 2, 5])
    while time.time() < end:
        await get(port, ip, 'f2')
        await asyncio.sleep(pause)


async def scraper(port: int, ip: str, rng: random.Random, end: float) -> None:
    pause = rng.uniform(0.05, 0.4)
    while time.time() < end:
        await get(port, ip, rng.choice(['f20', 'f200']))
        await asyncio.sleep(pause)


async def drive() -> None:
    end = time.time() + SECONDS
    clients = []
    for port, *_ in SERVERS:
        seeds = random.Random(port)
        rng = lambda: random.Random(seeds.random())
        clients += [browser(port, f'10.0.{i // 50}.{i % 50 + 1}', rng(), end) for i in range(150)]
        clients += [browser(port, f'10.9.0.{i // 10 + 1}', rng(), end) for i in range(40)]  # ten people per address
        clients += [poller(port, f'10.1.0.{i + 1}', rng(), end) for i in range(30)]
        clients += [scraper(port, f'10.2.0.{i + 1}', rng(), end) for i in range(12)]
    await asyncio.gather(*clients)


def backtest(policy: str, *args: str) -> tuple[float, dict[str, int]]:
    command = ['node', str(CLI), 'run', '--policy', policy, '--client', 'ip', '--show-addresses', '--top', '100000', '--json', '-', *args]
    result = json.loads(subprocess.run(command, capture_output=True, text=True, check=True).stdout)['results'][0]
    return result['blocked'] / result['requests'], {c['ip']: c['blocked'] for c in result['topClients']}


def compare(root: pathlib.Path) -> None:
    for port, _, _, policy in SERVERS:
        sent, blocked, slow = collections.Counter(), collections.Counter(), 0
        for line in (root / f'{port}.truth').read_text().splitlines():
            ip, status, took = line.split()
            sent[ip] += 1
            blocked[ip] += status.startswith('REJECTED')
            slow += float(took) >= 0.1
        total = sent.total()
        print(f'{policy}: nginx would have blocked {blocked.total() / total:.1%} of {total} requests; {slow / total:.0%} took 0.1 s or more')
        logs = [
            ('combined', [str(root / f'{port}.log')]),
            ('JSON, end time', [str(root / f'{port}.json')]),
            ('JSON, start time', ['--duration', 'request_time:s', str(root / f'{port}.json')]),
        ]
        for name, args in logs:
            share, by_address = backtest(policy, *args)
            wrong = sum(by_address.get(ip, 0) != blocked[ip] for ip in sent)
            print(f'  {name:17}{share:.1%} blocked; count wrong for {wrong} of {len(sent)} addresses')


def main() -> None:
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name)
        root.chmod(0o755)  # nginx workers may run as another user
        (root / 'www').mkdir()
        for file, size in FILES.items():
            (root / 'www' / file).write_bytes(bytes(size * 1000))
        (root / 'nginx.conf').write_text(config(root))
        nginx = subprocess.Popen(['nginx', '-c', str(root / 'nginx.conf')])
        try:
            time.sleep(1)
            asyncio.run(drive())
            time.sleep(1)
        finally:
            nginx.terminate()
            nginx.wait()
        compare(root)


if __name__ == '__main__':
    main()
