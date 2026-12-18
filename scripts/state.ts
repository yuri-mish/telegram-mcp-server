/**
 * Знімок стану проєкту: локальний git, розгорнута версія, здоровʼя сервісу
 * і помилки в логах за останній час.
 *
 *   npm run state            # за останню годину
 *   npm run state -- 24      # за останні 24 години
 *
 * Секрети не друкуються: з логів беруться лише рівні, коди операцій і лічильники.
 */
import { execFileSync } from 'node:child_process';

const HOURS = Number(process.argv[2] ?? 1) || 1;
const HOST = 'example.com';
const REMOTE_DIR = '/home/deploy/telegram-mcp';
const HEALTH = 'https://tg.example.com/healthz';

function run(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: 30_000 }).trim();
  } catch (err) {
    const е = err as { stdout?: string; stderr?: string; message: string };
    return `(помилка: ${(е.stderr || е.stdout || е.message).trim().split('\n')[0]})`;
  }
}

const git = (...args: string[]): string => run('git', args);
const ssh = (script: string): string => run('ssh', [HOST, script]);

function section(title: string): void {
  console.log(`\n\x1b[36m── ${title} ${'─'.repeat(Math.max(0, 58 - title.length))}\x1b[0m`);
}

// --- локальний git ---
section('Локальний git');
const head = git('rev-parse', 'HEAD');
console.log(git('log', '--oneline', '-5'));
const dirty = git('status', '--short');
console.log(dirty ? `\nНезакомічені зміни:\n${dirty}` : '\nРобоче дерево чисте.');

// Чи розійшлись гілки: комміти, яких немає на боці деплою, і навпаки.
git('fetch', 'deploy', '--quiet');
const ahead = git('log', '--oneline', 'deploy/main..HEAD');
const behind = git('log', '--oneline', 'HEAD..deploy/main');
if (ahead) console.log(`\nНе розгорнуто (є локально, немає на сервері):\n${ahead}`);
if (behind) console.log(`\nУВАГА: на сервері є те, чого немає локально:\n${behind}`);
if (!ahead && !behind) console.log('Локальна гілка і сервер збігаються.');

// --- сервер ---
section('Сервер');
const deployed = ssh(`cat ${REMOTE_DIR}/.deployed-sha 2>/dev/null || echo "?"`);
console.log(`розгорнуто: ${deployed.slice(0, 8)}${deployed.startsWith(head.slice(0, 8)) ? ' (= локальний HEAD)' : ' (відрізняється від локального HEAD ' + head.slice(0, 8) + ')'}`);
console.log(`healthz:    ${run('curl', ['-s', '--max-time', '10', HEALTH]) || '(недоступний)'}`);
console.log(
  ssh(
    `docker inspect telegram-mcp --format 'docker:     {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}} перезапусків={{.RestartCount}} образ={{.Image}}'`
  )
);

// --- логи ---
section(`Логи за останні ${HOURS} год`);
const logScript = `cd ${REMOTE_DIR} && python3 - <<'PY'
import json, glob, gzip, datetime, collections
cutoff = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=${HOURS})).isoformat()
levels = collections.Counter()
ops = collections.Counter()
problems = []
for path in sorted(glob.glob("logs/out*.jsonl*")):
    opener = gzip.open if path.endswith(".gz") else open
    for line in opener(path, "rt", encoding="utf-8", errors="replace"):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        if o.get("time", "") < cutoff:
            continue
        levels[o.get("level", "?")] += 1
        op = o.get("op", "")
        if op:
            ops[op] += 1
        if o.get("level") in ("error", "fatal"):
            problems.append((o["time"][11:19], op, (o.get("err") or {}).get("message", o.get("msg", ""))[:90]))
print("рівні:    " + (", ".join(f"{k}={v}" for k, v in sorted(levels.items())) or "немає записів"))
interesting = {k: v for k, v in ops.items() if k.startswith(("auth.login", "tool.", "auth.token"))}
print("операції: " + (", ".join(f"{k}={v}" for k, v in sorted(interesting.items())) or "немає"))
if problems:
    print("\\nПомилки:")
    for t, op, msg in problems[-10:]:
        print(f"  {t}  {op or '-'}  {msg}")
else:
    print("помилок немає")
PY`;
console.log(ssh(logScript));
console.log('');
