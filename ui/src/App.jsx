import React, { useState, useEffect, useRef } from 'react';
import {
    BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LineChart, Line
} from 'recharts';
import {
    Play, History, LayoutDashboard, Activity, Terminal, ExternalLink, RefreshCw, XCircle, CheckCircle2, AlertCircle
} from 'lucide-react';

const API_BASE = 'http://localhost:3000/api';

function isoDateOffset(days) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return d.toISOString().slice(0, 10);
}

function defaultBacktestParams() {
    return {
        from: '',
        to: '',
        maxMarkets: 50,
        bankroll: 1000,
        seed: 42,
        include: 'all',
        maxBetPct: '',
        refreshCache: false
    };
}

function defaultWalkforwardParams() {
    return {
        // Match script defaults so the form is runnable without manual date input.
        from: isoDateOffset(-30),
        to: isoDateOffset(0),
        trainDays: 14,
        testDays: 7,
        stepDays: 7,
        maxFolds: '',
        maxMarketsPerFold: 50,
        bankroll: 1000,
        seed: 42,
        include: 'all',
        exclude: '',
        maxBetPct: '',
        carryBankroll: false,
        refreshCache: false
    };
}

export default function App() {
    const [activeTab, setActiveTab] = useState('dashboard');
    const [jobs, setJobs] = useState([]);
    const [selectedRun, setSelectedRun] = useState(null);

    useEffect(() => {
        fetchJobs();
        const interval = setInterval(fetchJobs, 5000);
        return () => clearInterval(interval);
    }, []);

    const fetchJobs = async () => {
        try {
            const res = await fetch(`${API_BASE}/jobs`);
            const data = await res.json();
            setJobs(data);
        } catch (err) {
            console.error('Failed to fetch jobs:', err);
        }
    };

    const handleViewReport = (run) => {
        setSelectedRun(run);
        setActiveTab('run-details');
    };

    const renderContent = () => {
        switch (activeTab) {
            case 'dashboard': return <DashboardView jobs={jobs} setActiveTab={setActiveTab} />;
            case 'backtest': return <JobForm type="backtest" />;
            case 'walkforward': return <JobForm type="walkforward" />;
            case 'runs': return <RunsView onViewReport={handleViewReport} />;
            case 'run-details': return <RunDetailsView run={selectedRun} onBack={() => setActiveTab('runs')} />;
            default: return <DashboardView jobs={jobs} setActiveTab={setActiveTab} />;
        }
    };

    return (
        <div className="app-container">
            <div className="sidebar">
                <div className="sidebar-header">
                    <h2 style={{ fontSize: '18px', margin: 0, color: '#58a6ff' }}>PolyAssistant</h2>
                    <div style={{ fontSize: '10px', color: '#8b949e', marginTop: '4px' }}>Local Operator Dashboard</div>
                </div>
                <nav className="sidebar-nav">
                    <NavItem active={activeTab === 'dashboard'} onClick={() => setActiveTab('dashboard')} icon={<LayoutDashboard size={18} />} label="Dashboard" />
                    <NavItem active={activeTab === 'backtest'} onClick={() => setActiveTab('backtest')} icon={<Play size={18} />} label="Backtest" />
                    <NavItem active={activeTab === 'walkforward'} onClick={() => setActiveTab('walkforward')} icon={<Activity size={18} />} label="Walk-Forward" />
                    <NavItem active={activeTab === 'runs'} onClick={() => setActiveTab('runs')} icon={<History size={18} />} label="History" />
                </nav>
                <div style={{ padding: '16px', borderTop: '1px solid #30363d' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#8b949e', fontSize: '12px' }}>
                        <div style={{ width: '8px', height: '8px', borderRadius: '50%', backgroundColor: '#238636' }}></div>
                        System Online
                    </div>
                </div>
            </div>
            <main className="main-content">
                {renderContent()}
            </main>
        </div>
    );
}

function NavItem({ active, onClick, icon, label }) {
    return (
        <a className={`nav-item ${active ? 'active' : ''}`} onClick={(e) => { e.preventDefault(); onClick(); }}>
            {icon}
            <span>{label}</span>
        </a>
    );
}

function DashboardView({ jobs, setActiveTab }) {
    const runningJobs = jobs.filter(j => j.status === 'running');
    const recentJobs = [...jobs].reverse().slice(0, 5);

    return (
        <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '32px' }}>
                <h1>Dashboard</h1>
                <div style={{ display: 'flex', gap: '12px' }}>
                    <button className="btn btn-primary" onClick={() => setActiveTab('backtest')}>New Backtest</button>
                    <button className="btn btn-primary" onClick={() => setActiveTab('walkforward')}>New Walk-Forward</button>
                </div>
            </div>

            <div className="grid">
                <div className="card">
                    <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <Activity size={20} color="#58a6ff" /> Active Jobs
                    </h3>
                    {runningJobs.length === 0 ? (
                        <div style={{ color: '#8b949e', padding: '20px 0' }}>No jobs currently running.</div>
                    ) : (
                        runningJobs.map(job => (
                            <div key={job.id} style={{ padding: '12px', border: '1px solid #30363d', borderRadius: '6px', marginBottom: '8px' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                                    <span style={{ fontWeight: 600 }}>{job.type.toUpperCase()}</span>
                                    <span className="status-tag status-running">RUNNING</span>
                                </div>
                                <div style={{ fontSize: '12px', color: '#8b949e' }}>Started: {new Date(job.createdAt).toLocaleTimeString()}</div>
                            </div>
                        ))
                    )}
                </div>

                <div className="card">
                    <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <History size={20} color="#58a6ff" /> Recent Activity
                    </h3>
                    <div className="table-responsive">
                        <table className="table">
                            <thead>
                                <tr>
                                    <th>Job</th>
                                    <th>Status</th>
                                    <th>Time</th>
                                </tr>
                            </thead>
                            <tbody>
                                {recentJobs.map(job => (
                                    <tr key={job.id}>
                                        <td>{job.type}</td>
                                        <td><span className={`status-tag status-${job.status}`}>{job.status}</span></td>
                                        <td style={{ fontSize: '12px' }}>{new Date(job.createdAt).toLocaleDateString()}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    );
}

function JobForm({ type }) {
    const [params, setParams] = useState(() => (
        type === 'backtest' ? defaultBacktestParams() : defaultWalkforwardParams()
    ));
    const [jobId, setJobId] = useState(null);
    const [logs, setLogs] = useState([]);
    const logEndRef = useRef(null);

    useEffect(() => {
        if (logEndRef.current) {
            logEndRef.current.scrollIntoView({ behavior: 'smooth' });
        }
    }, [logs]);

    const handleSubmit = async (e) => {
        e.preventDefault();
        setLogs([]);

        // Ensure numeric fields are numbers
        const payload = { ...params };
        const numericFields = ['maxMarkets', 'bankroll', 'seed', 'trainDays', 'testDays', 'stepDays', 'maxFolds', 'maxMarketsPerFold', 'maxBetPct'];
        numericFields.forEach(field => {
            if (payload[field] !== undefined && payload[field] !== '') {
                payload[field] = Number(payload[field]);
            } else if (payload[field] === '') {
                delete payload[field];
            }
        });

        try {
            const res = await fetch(`${API_BASE}/jobs/${type}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json();
            setJobId(data.jobId);

            const eventSource = new EventSource(`${API_BASE}/jobs/${data.jobId}/logs`);
            eventSource.onmessage = (event) => {
                const msg = JSON.parse(event.data);
                if (msg.text) {
                    setLogs(prev => [...prev, msg.text]);
                }
                if (msg.status && msg.status !== 'running') {
                    // Keep a small delay to show final logs
                    setTimeout(() => eventSource.close(), 1000);
                }
            };
            eventSource.onerror = () => {
                eventSource.close();
            };
        } catch (err) {
            console.error('Failed to start job:', err);
            alert('Failed to start job');
        }
    };

    const handleChange = (e) => {
        const { name, value, type, checked } = e.target;
        setParams(prev => ({ ...prev, [name]: type === 'checkbox' ? checked : value }));
    };

    return (
        <div>
            <h1>Submit {type === 'backtest' ? 'Backtest' : 'Walk-Forward'}</h1>
            <div className="grid" style={{ gridTemplateColumns: jobId ? '400px 1fr' : '1fr' }}>
                <div className="card">
                    <form onSubmit={handleSubmit}>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', marginBottom: '16px' }}>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>From (YYYY-MM-DD)</label>
                                <input style={{ width: '100%' }} name="from" placeholder="YYYY-MM-DD" value={params.from} onChange={handleChange} />
                            </div>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>To (YYYY-MM-DD)</label>
                                <input style={{ width: '100%' }} name="to" placeholder="YYYY-MM-DD" value={params.to} onChange={handleChange} />
                            </div>
                        </div>

                        {type === 'backtest' ? (
                            <>
                                <div style={{ marginBottom: '16px' }}>
                                    <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Max Markets</label>
                                    <input style={{ width: '100%' }} type="number" name="maxMarkets" value={params.maxMarkets} onChange={handleChange} />
                                </div>
                            </>
                        ) : (
                            <>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px', marginBottom: '16px' }}>
                                    <div>
                                        <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Train Days</label>
                                        <input style={{ width: '100%' }} type="number" name="trainDays" value={params.trainDays} onChange={handleChange} />
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Test Days</label>
                                        <input style={{ width: '100%' }} type="number" name="testDays" value={params.testDays} onChange={handleChange} />
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Step Days</label>
                                        <input style={{ width: '100%' }} type="number" name="stepDays" value={params.stepDays} onChange={handleChange} />
                                    </div>
                                </div>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '16px' }}>
                                    <div>
                                        <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Max Folds</label>
                                        <input style={{ width: '100%' }} type="number" name="maxFolds" value={params.maxFolds} onChange={handleChange} />
                                    </div>
                                    <div>
                                        <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Max Markets/Fold</label>
                                        <input style={{ width: '100%' }} type="number" name="maxMarketsPerFold" value={params.maxMarketsPerFold} onChange={handleChange} />
                                    </div>
                                </div>
                            </>
                        )}

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '16px', marginBottom: '16px' }}>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Bankroll</label>
                                <input style={{ width: '100%' }} type="number" name="bankroll" value={params.bankroll} onChange={handleChange} />
                            </div>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Seed</label>
                                <input style={{ width: '100%' }} type="number" name="seed" value={params.seed} onChange={handleChange} />
                            </div>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Max Bet %</label>
                                <input style={{ width: '100%' }} type="number" name="maxBetPct" value={params.maxBetPct} onChange={handleChange} placeholder="Optional" />
                            </div>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', marginBottom: '16px' }}>
                            <div>
                                <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Include Strategies</label>
                                <input style={{ width: '100%' }} name="include" placeholder="all or v1,v2,v3,v4" value={params.include} onChange={handleChange} />
                            </div>
                            {type === 'walkforward' && (
                                <div>
                                    <label style={{ display: 'block', fontSize: '12px', color: '#8b949e', marginBottom: '4px' }}>Exclude Strategies</label>
                                    <input style={{ width: '100%' }} name="exclude" placeholder="v4..." value={params.exclude} onChange={handleChange} />
                                </div>
                            )}
                        </div>

                        <div style={{ display: 'flex', gap: '24px', marginBottom: '16px' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '14px', cursor: 'pointer' }}>
                                <input type="checkbox" name="refreshCache" checked={params.refreshCache} onChange={handleChange} />
                                Refresh Cache
                            </label>

                            {type === 'walkforward' && (
                                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '14px', cursor: 'pointer' }}>
                                    <input type="checkbox" name="carryBankroll" checked={params.carryBankroll} onChange={handleChange} />
                                    Carry Bankroll
                                </label>
                            )}
                        </div>

                        <button className="btn btn-primary" style={{ width: '100%', padding: '12px' }} disabled={!!jobId && logs.length > 0 && !logs[logs.length - 1].toLowerCase().includes('complete')}>
                            {jobId ? 'Running...' : 'Start Job'}
                        </button>
                    </form>
                </div>

                {jobId && (
                    <div className="card" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                        <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}><Terminal size={18} /> Live Logs</h3>
                        <pre style={{ flex: 1, maxHeight: '500px', margin: 0 }}>
                            {logs.map((log, i) => (
                                <div key={i}>{log}</div>
                            ))}
                            <div ref={logEndRef} />
                        </pre>
                    </div>
                )}
            </div>
        </div>
    );
}

function RunsView({ onViewReport }) {
    const [type, setType] = useState('backtest');
    const [runs, setRuns] = useState([]);

    useEffect(() => {
        fetchRuns();
    }, [type]);

    const fetchRuns = async () => {
        try {
            const res = await fetch(`${API_BASE}/runs/${type}`);
            const data = await res.json();
            setRuns(data);
        } catch (err) {
            console.error('Failed to fetch runs:', err);
        }
    };

    return (
        <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '32px' }}>
                <h1>Historical Runs</h1>
                <div style={{ background: '#161b22', padding: '4px', borderRadius: '8px', border: '1px solid #30363d' }}>
                    <button
                        className={`btn ${type === 'backtest' ? 'btn-primary' : ''}`}
                        style={{ border: 'none', background: type === 'backtest' ? undefined : 'transparent' }}
                        onClick={() => setType('backtest')}
                    >Backtests</button>
                    <button
                        className={`btn ${type === 'walkforward' ? 'btn-primary' : ''}`}
                        style={{ border: 'none', background: type === 'walkforward' ? undefined : 'transparent' }}
                        onClick={() => setType('walkforward')}
                    >Walk-Forward</button>
                </div>
            </div>

            <div className="card">
                {runs.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: '40px', color: '#8b949e' }}>No runs found in logs/{type}.</div>
                ) : (
                    <table className="table">
                        <thead>
                            <tr>
                                <th>Run ID</th>
                                <th>Created At</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {runs.map(run => (
                                <tr key={run.id}>
                                    <td><code style={{ color: '#58a6ff' }}>{run.id}</code></td>
                                    <td>{new Date(run.createdAt).toLocaleString()}</td>
                                    <td>
                                        <button className="btn" onClick={() => onViewReport(run)}>View Report</button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </div>
    );
}

function RunDetailsView({ run, onBack }) {
    const [report, setReport] = useState(null);
    const [championPath, setChampionPath] = useState([]);

    useEffect(() => {
        if (!run) return;
        fetchReport();
    }, [run]);

    const fetchReport = async () => {
        try {
            if (run.type === 'backtest') {
                const res = await fetch(`${API_BASE}/runs/backtest/${run.id}/report`);
                const data = await res.json();
                setReport(data);
            } else {
                const res = await fetch(`${API_BASE}/runs/walkforward/${run.id}/summary`);
                const data = await res.json();
                setReport(data);

                const res2 = await fetch(`${API_BASE}/runs/walkforward/${run.id}/champion-path`);
                const data2 = await res2.json();
                setChampionPath(data2);
            }
        } catch (err) {
            console.error('Failed to fetch report:', err);
        }
    };

    if (!report) return <div>Loading report...</div>;

    // Normalization Layer
    let normalizedStrategies = [];
    if (run.type === 'backtest') {
        // Backtest report uses report.strategies as a map
        const source = report.strategies ?? report.results ?? {};
        normalizedStrategies = Object.entries(source).map(([id, s]) => ({
            strategy: id,
            totalPnl: s.stats?.totalPnl ?? s.totalPnl ?? 0,
            roi: s.stats?.roi ?? s.roi ?? 0,
            winRate: s.stats?.winRate ?? s.winRate ?? 0,
            tradeCount: s.stats?.totalTrades ?? s.tradeCount ?? 0,
            maxDrawdown: s.stats?.maxDrawdown ?? s.maxDrawdown ?? 0
        }));
    } else {
        // Walk-forward uses report.strategies as an array
        normalizedStrategies = (report.strategies ?? []).map(s => ({
            strategy: s.strategy,
            totalPnl: s.totalPnl ?? 0,
            roi: s.meanFoldRoi ?? s.roi ?? 0,
            winRate: s.totalWinRate ?? s.winRate ?? 0,
            tradeCount: s.totalTrades ?? s.tradeCount ?? 0,
            maxDrawdown: s.worstFoldRoi ?? s.maxDrawdown ?? 0,
            consistency: s.consistencyScore ?? 0
        }));
    }

    const chartData = normalizedStrategies.map(s => ({
        name: s.strategy,
        pnl: parseFloat(s.totalPnl),
        roi: parseFloat(s.roi)
    }));

    return (
        <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '16px', marginBottom: '32px' }}>
                <button className="btn" onClick={onBack}>← Back</button>
                <h1>Run Report: <span style={{ color: '#8b949e', fontSize: '20px' }}>{run.id}</span></h1>
            </div>

            <div className="grid">
                <div className="card" style={{ gridColumn: 'span 2' }}>
                    <h3>Performance Charts</h3>
                    <div style={{ display: 'flex', gap: '24px', height: '300px' }}>
                        <div style={{ flex: 1 }}>
                            <h4 style={{ textAlign: 'center', fontSize: '14px', color: '#8b949e' }}>Total PnL</h4>
                            <ResponsiveContainer width="100%" height="100%">
                                <BarChart data={chartData}>
                                    <CartesianGrid strokeDasharray="3 3" stroke="#30363d" />
                                    <XAxis dataKey="name" stroke="#8b949e" />
                                    <YAxis stroke="#8b949e" />
                                    <Tooltip contentStyle={{ background: '#161b22', border: '1px solid #30363d' }} />
                                    <Bar dataKey="pnl" fill="#58a6ff" />
                                </BarChart>
                            </ResponsiveContainer>
                        </div>
                        <div style={{ flex: 1 }}>
                            <h4 style={{ textAlign: 'center', fontSize: '14px', color: '#8b949e' }}>ROI %</h4>
                            <ResponsiveContainer width="100%" height="100%">
                                <BarChart data={chartData}>
                                    <CartesianGrid strokeDasharray="3 3" stroke="#30363d" />
                                    <XAxis dataKey="name" stroke="#8b949e" />
                                    <YAxis stroke="#8b949e" />
                                    <Tooltip contentStyle={{ background: '#161b22', border: '1px solid #30363d' }} />
                                    <Bar dataKey="roi" fill="#3fb950" />
                                </BarChart>
                            </ResponsiveContainer>
                        </div>
                    </div>
                </div>
            </div>

            <div className="card" style={{ marginTop: '24px' }}>
                <h3>Strategy Benchmarks</h3>
                <table className="table">
                    <thead>
                        <tr>
                            <th>Strategy</th>
                            <th>Trades</th>
                            <th>Net PnL</th>
                            <th>ROI</th>
                            <th>Win Rate</th>
                            <th>Max DD</th>
                            {run.type === 'walkforward' && <th>Consistency</th>}
                        </tr>
                    </thead>
                    <tbody>
                        {normalizedStrategies.map((s, i) => (
                            <tr key={i}>
                                <td style={{ fontWeight: 600 }}>{s.strategy}</td>
                                <td>{s.tradeCount}</td>
                                <td className={s.totalPnl >= 0 ? 'pnl-pos' : 'pnl-neg'}>
                                    ${Number(s.totalPnl).toFixed(2)}
                                </td>
                                <td className={s.roi >= 0 ? 'pnl-pos' : 'pnl-neg'}>
                                    {Number(s.roi).toFixed(2)}%
                                </td>
                                <td>{Number(s.winRate).toFixed(1)}%</td>
                                <td className="pnl-neg">{Number(s.maxDrawdown).toFixed(2)}%</td>
                                {run.type === 'walkforward' && <td>{(s.consistency * 100).toFixed(0)}%</td>}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>

            {run.type === 'walkforward' && championPath.length > 0 && (
                <div className="card" style={{ marginTop: '24px' }}>
                    <h3>Champion Path</h3>
                    <div style={{ height: '300px' }}>
                        <ResponsiveContainer width="100%" height="100%">
                            <LineChart data={championPath}>
                                <CartesianGrid strokeDasharray="3 3" stroke="#30363d" />
                                <XAxis dataKey="fold" stroke="#8b949e" />
                                <YAxis stroke="#8b949e" />
                                <Tooltip contentStyle={{ background: '#161b22', border: '1px solid #30363d' }} />
                                <Line type="monotone" dataKey="roi" stroke="#58a6ff" strokeWidth={2} dot={{ fill: '#58a6ff' }} />
                            </LineChart>
                        </ResponsiveContainer>
                    </div>
                </div>
            )}
        </div>
    );
}
