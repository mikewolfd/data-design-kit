/** Answers questions one at a time, each in a process of its own that is stopped when it takes too much. */
import { fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { limits, type Answer, type Problem, type Question } from './shared';

/** Nothing else of this process's surroundings reaches the one that runs a stranger's SQL. */
const env = { DUCKDB_EXTENSIONS: process.env.DUCKDB_EXTENSIONS ?? '' };
const child = new URL('./answer.js', import.meta.url);

/** How much memory a process holds now, or nothing once it has ended. */
const heldBy = async (pid: number) => {
  const pages = await readFile(`/proc/${pid}/statm`, 'utf8').catch(() => '');
  return Number(pages.split(' ')[1] ?? 0) * 4096;
};

function ask(question: Question, deadline: number, gone: AbortSignal): Promise<Answer | Problem> {
  return new Promise((done) => {
    const run = fork(child, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env });
    const end = (said: Answer | Problem) => {
      clearInterval(watch);
      clearTimeout(clock);
      gone.removeEventListener('abort', leave);
      run.kill('SIGKILL');
      done(said);
    };
    const leave = () => end({ problem: 'time' });
    const watch = setInterval(async () => {
      if (run.pid && (await heldBy(run.pid)) > limits.processBytes) end({ problem: 'memory' });
    }, 50);
    const clock = setTimeout(leave, Math.max(0, deadline - Date.now()));
    gone.addEventListener('abort', leave, { once: true });
    run.once('message', (said) => end(said as Answer | Problem));
    run.once('error', () => end({ problem: 'broken' }));
    /* The machine stops a process outright when memory runs out. */
    run.once('exit', (_, signal) => end({ problem: signal ? 'memory' : 'broken' }));
    run.send(question, () => {});
  });
}

async function questionIn(request: IncomingMessage): Promise<Question | undefined> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > limits.questionBytes) return undefined;
    parts.push(part);
  }
  try {
    const { tables, sql, limit } = JSON.parse(Buffer.concat(parts).toString('utf8'));
    return Array.isArray(tables) &&
      tables.length &&
      typeof sql === 'string' &&
      Number.isInteger(limit) &&
      limit > 0 &&
      limit <= 100
      ? { tables, sql, limit }
      : undefined;
  } catch {
    return undefined;
  }
}

const statuses: Partial<Record<Problem['problem'], number>> = { busy: 503, sql: 400, broken: 500 };
let turn: Promise<unknown> = Promise.resolve();
let waiting = 0;

export const server = createServer(async (request, response) => {
  const say = (status: number, said: object) => {
    const text = JSON.stringify(said);
    const fits = Buffer.byteLength(text) <= limits.answerBytes;
    response.writeHead(fits ? status : 413, { 'content-type': 'application/json' });
    response.end(fits ? text : JSON.stringify({ problem: 'size' } satisfies Problem));
  };
  if (request.method !== 'POST') return say(200, { ready: true });
  const question = await questionIn(request);
  if (!question) return say(400, { problem: 'sql', says: 'The question could not be read.' });
  if (waiting > limits.waiting) return say(503, { problem: 'busy' });
  waiting += 1;
  const gone = new AbortController();
  response.once('close', () => gone.abort());
  /* The wait counts too: whoever asked has only so much patience. */
  const deadline = Date.now() + limits.milliseconds;
  const mine = turn.then(() =>
    gone.signal.aborted || Date.now() > deadline - 2000
      ? ({ problem: 'busy' } as const)
      : ask(question, deadline, gone.signal),
  );
  turn = mine;
  const said = await mine;
  waiting -= 1;
  say('problem' in said ? (statuses[said.problem] ?? 422) : 200, said);
});

server.listen(Number(process.env.PORT ?? 8080));
