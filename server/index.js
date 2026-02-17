import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const JOBS_FILE = path.join(ROOT_DIR, 'logs', 'ui_jobs.json');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');

// Ensure logs directory exists
if (!fs.existsSync(LOGS_DIR)) {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
}

const app = express();
const port = 3000;

app.use(cors());
app.use(morgan('dev'));
app.use(express.json());

const STRATEGY_ALIASES = {
    v1: 'v1_baseline',
    v2: 'v2_aggressive',
    v3: 'v3_momentum_confirmed',
    v4: 'v4_contrarian_reversion'
};

function normalizeStrategyList(rawValue) {
    if (typeof rawValue !== 'string') return rawValue;
    const trimmed = rawValue.trim();
    if (!trimmed) return null;
    if (trimmed.toLowerCase() === 'all' || trimmed === '*') return null;

    const normalized = trimmed
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => STRATEGY_ALIASES[s.toLowerCase()] || s);

    // Deduplicate while preserving order
    const unique = [...new Set(normalized)];
    if (unique.length === 0) return null;
    if (unique.some((s) => s.toLowerCase() === 'all' || s === '*')) return null;
    return unique.join(',');
}

// In-memory job state
let jobs = [];

// Load jobs from file
if (fs.existsSync(JOBS_FILE)) {
    try {
        jobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
        // Any job that was 'running' when server stopped is now 'failed' or 'unknown'
        jobs.forEach(j => {
            if (j.status === 'running') j.status = 'failed';
        });
    } catch (err) {
        console.error('Failed to load jobs file:', err);
    }
}

// Helper to save jobs
function saveJobs() {
    fs.writeFileSync(JOBS_FILE, JSON.stringify(jobs, null, 2));
}

// Job event emitters for SSE
const logEmitters = new Map();

// --- Endpoints ---

// GET /api/jobs - List all jobs
app.get('/api/jobs', (req, res) => {
    res.json(jobs);
});

// GET /api/jobs/:id - Get job details
app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.find(j => j.id === req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
});

// POST /api/jobs/backtest - Launch backtest
app.post('/api/jobs/backtest', (req, res) => {
    const params = req.body;
    const jobId = `job_bt_${Date.now()}`;
    const include = normalizeStrategyList(params.include);
    const args = [
        path.join(ROOT_DIR, 'scripts', 'backtest_multistrat.js'),
        '--from', params.from,
        '--to', params.to,
        '--maxMarkets', params.maxMarkets || 50,
        '--bankroll', params.bankroll || 1000,
        '--seed', params.seed || 42,
    ];
    if (include) args.push('--include', include);
    if (params.maxBetPct) args.push('--maxBetPct', params.maxBetPct);
    if (params.refreshCache) args.push('--refreshCache');

    startJob(jobId, 'backtest', args);
    res.json({ jobId });
});

// POST /api/jobs/walkforward - Launch walk-forward
app.post('/api/jobs/walkforward', (req, res) => {
    const params = req.body;
    const jobId = `job_wf_${Date.now()}`;
    const include = normalizeStrategyList(params.include);
    const exclude = normalizeStrategyList(params.exclude);
    const args = [
        path.join(ROOT_DIR, 'scripts', 'walk_forward_multistrat.js'),
        '--from', params.from,
        '--to', params.to,
        '--trainDays', params.trainDays || 14,
        '--testDays', params.testDays || 7,
        '--stepDays', params.stepDays || 7,
        '--bankroll', params.bankroll || 1000,
        '--seed', params.seed || 42,
    ];
    if (params.maxFolds) args.push('--maxFolds', params.maxFolds);
    if (params.maxMarketsPerFold) args.push('--maxMarketsPerFold', params.maxMarketsPerFold);
    if (include) args.push('--include', include);
    if (exclude) args.push('--exclude', exclude);
    if (params.maxBetPct) args.push('--maxBetPct', params.maxBetPct);
    if (params.carryBankroll) args.push('--carryBankroll');
    if (params.refreshCache) args.push('--refreshCache');

    startJob(jobId, 'walkforward', args);
    res.json({ jobId });
});

// GET /api/jobs/:id/logs - SSE log stream
app.get('/api/jobs/:id/logs', (req, res) => {
    const jobId = req.params.id;
    const job = jobs.find(j => j.id === jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Send existing logs
    if (job.logs) {
        job.logs.forEach(line => {
            res.write(`data: ${JSON.stringify({ text: line })}\n\n`);
        });
    }

    if (job.status === 'running') {
        const onLog = (data) => {
            res.write(`data: ${JSON.stringify(data)}\n\n`);
        };
        if (!logEmitters.has(jobId)) logEmitters.set(jobId, []);
        logEmitters.get(jobId).push(onLog);

        req.on('close', () => {
            const list = logEmitters.get(jobId);
            if (list) {
                const idx = list.indexOf(onLog);
                if (idx > -1) list.splice(idx, 1);
            }
        });
    } else {
        res.end();
    }
});

// GET /api/runs - List historical runs from logs folder
app.get('/api/runs/:type', (req, res) => {
    const { type } = req.params;
    const dir = path.join(LOGS_DIR, type);
    if (!fs.existsSync(dir)) return res.json([]);

    const runs = fs.readdirSync(dir)
        .filter(f => fs.statSync(path.join(dir, f)).isDirectory())
        .map(runId => {
            const runPath = path.join(dir, runId);
            const stats = fs.statSync(runPath);
            return {
                id: runId,
                type,
                createdAt: stats.birthtime,
                path: runPath
            };
        })
        .sort((a, b) => b.createdAt - a.createdAt);

    res.json(runs);
});

// GET /api/runs/backtest/:runId/report
app.get('/api/runs/backtest/:runId/report', (req, res) => {
    const { runId } = req.params;
    const reportPath = path.join(LOGS_DIR, 'backtest', runId, 'report.json');
    if (!fs.existsSync(reportPath)) return res.status(404).json({ error: 'Report not found' });
    res.json(JSON.parse(fs.readFileSync(reportPath, 'utf8')));
});

// GET /api/runs/walkforward/:runId/summary
app.get('/api/runs/walkforward/:runId/summary', (req, res) => {
    const { runId } = req.params;
    const summaryPath = path.join(LOGS_DIR, 'walkforward', runId, 'overall_strategy_summary.json');
    if (!fs.existsSync(summaryPath)) return res.status(404).json({ error: 'Summary not found' });
    res.json(JSON.parse(fs.readFileSync(summaryPath, 'utf8')));
});

// GET /api/runs/walkforward/:runId/champion-path
app.get('/api/runs/walkforward/:runId/champion-path', (req, res) => {
    const { runId } = req.params;
    const csvPath = path.join(LOGS_DIR, 'walkforward', runId, 'champion_path.csv');
    if (!fs.existsSync(csvPath)) return res.status(404).json({ error: 'Champion path not found' });

    const lines = fs.readFileSync(csvPath, 'utf8').split('\n').filter(Boolean);
    const header = lines[0].split(',');
    const data = lines.slice(1).map(line => {
        const values = line.split(',');
        return header.reduce((obj, key, i) => {
            obj[key] = values[i];
            return obj;
        }, {});
    });
    res.json(data);
});

// --- Job Runner ---

function startJob(jobId, type, args) {
    const job = {
        id: jobId,
        type,
        status: 'running',
        createdAt: new Date(),
        args,
        logs: [],
        outputDir: null
    };
    jobs.push(job);
    saveJobs();

    console.log(`Starting job ${jobId}: node ${args.join(' ')}`);
    const child = spawn('node', args, { cwd: ROOT_DIR });

    child.stdout.on('data', (data) => {
        const text = data.toString();
        job.logs.push(text);
        emitLog(jobId, { text });

        // Try to capture output directory from logs
        const match = text.match(/Output:\s*(.*)/);
        if (match) {
            job.outputDir = match[1].trim();
        }
    });

    child.stderr.on('data', (data) => {
        const text = data.toString();
        job.logs.push(`ERROR: ${text}`);
        emitLog(jobId, { text: `ERROR: ${text}`, isError: true });
    });

    child.on('close', (code) => {
        job.status = code === 0 ? 'completed' : 'failed';
        job.completedAt = new Date();
        saveJobs();
        emitLog(jobId, { status: job.status });
        console.log(`Job ${jobId} finished with code ${code}`);
    });
}

function emitLog(jobId, data) {
    const emitters = logEmitters.get(jobId);
    if (emitters) {
        emitters.forEach(emit => emit(data));
    }
}

app.listen(port, () => {
    console.log(`Backend listening at http://localhost:${port}`);
});
