import React, { useState, useEffect, useRef } from 'react';
import { 
  Shield, 
  ShieldAlert, 
  Activity, 
  Zap, 
  Globe, 
  Sliders, 
  Database, 
  RefreshCw, 
  Play, 
  Server, 
  Wifi, 
  WifiOff, 
  CheckCircle,
  AlertOctagon,
  Settings,
  Terminal,
  Skull
} from 'lucide-react';

interface LogEvent {
  timestamp: string;
  ip: string;
  method: string;
  path: string;
  user_agent: string;
  payload: string;
  status: number;
  latency_ms: number;
  country: string;
  blocked: boolean;
  reason: string;
}

interface SecurityAlert {
  timestamp: string;
  ip: string;
  country: string;
  path: string;
  payload: string;
  threat: string;
  action: string;
}

interface Metrics {
  total_requests: number;
  blocked_requests: number;
  error_requests: number;
  success_requests: number;
  total_threats: number;
}

export default function App() {
  const [metrics, setMetrics] = useState<Metrics>({
    total_requests: 0,
    blocked_requests: 0,
    error_requests: 0,
    success_requests: 0,
    total_threats: 0,
  });

  const [logs, setLogs] = useState<LogEvent[]>([]);
  const [alerts, setAlerts] = useState<SecurityAlert[]>([]);
  const [geoDistribution, setGeoDistribution] = useState<Record<string, number>>({});
  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  
  // Rate Limit Sliders State
  const [capacity, setCapacity] = useState<number>(20);
  const [refillRate, setRefillRate] = useState<number>(5);
  const [isUpdatingConfig, setIsUpdatingConfig] = useState<boolean>(false);
  const [configToast, setConfigToast] = useState<string | null>(null);

  // Simulation Running State
  const [simType, setSimType] = useState<null | 'normal' | 'ddos' | 'sqli'>(null);
  const [simCounter, setSimCounter] = useState<number>(0);
  const [isAlertFlashing, setIsAlertFlashing] = useState<boolean>(false);

  // SVG Chart data: store rolling RPS count
  const [rpsHistory, setRpsHistory] = useState<number[]>(Array(20).fill(0));
  const rpsCountRef = useRef<number>(0);

  const socketRef = useRef<WebSocket | null>(null);
  const simIntervalRef = useRef<any>(null);
  const logTerminalEndRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll terminal
  useEffect(() => {
    if (logTerminalEndRef.current) {
      logTerminalEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logs]);

  // Connect to WebSocket Server
  useEffect(() => {
    connectWS();
    
    // Timer to calculate sliding window RPS for the graph (runs every 1s)
    const rpsTimer = setInterval(() => {
      setRpsHistory((prev) => {
        const next = [...prev.slice(1), rpsCountRef.current];
        rpsCountRef.current = 0; // Reset counter for next second
        return next;
      });
    }, 1000);

    return () => {
      if (socketRef.current) socketRef.current.close();
      clearInterval(rpsTimer);
      stopSimulation();
    };
  }, []);

  const connectWS = () => {
    setWsStatus('connecting');
    const ws = new WebSocket('ws://localhost:8081/ws');
    socketRef.current = ws;

    ws.onopen = () => {
      setWsStatus('connected');
    };

    ws.onclose = () => {
      setWsStatus('disconnected');
      // Retry connection after 5 seconds
      setTimeout(connectWS, 5000);
    };

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'init_stats') {
        setMetrics(msg.data);
        if (msg.data.geo_distribution) {
          setGeoDistribution(msg.data.geo_distribution);
        }
      } else if (msg.type === 'feed') {
        const logData = msg.data as LogEvent;
        // Increment rps count
        rpsCountRef.current += 1;

        setLogs((prev) => [...prev.slice(-99), logData]); // keep last 100 logs
        setMetrics((prev) => {
          const isBlocked = logData.blocked;
          const isErr = logData.status >= 400 && logData.status !== 429 && logData.status !== 403;
          return {
            total_requests: prev.total_requests + 1,
            blocked_requests: prev.blocked_requests + (isBlocked ? 1 : 0),
            error_requests: prev.error_requests + (isErr ? 1 : 0),
            success_requests: prev.success_requests + (!isBlocked && !isErr ? 1 : 0),
            total_threats: prev.total_threats
          };
        });

        // Update Geo distribution
        setGeoDistribution((prev) => ({
          ...prev,
          [logData.country]: (prev[logData.country] || 0) + 1
        }));

      } else if (msg.type === 'alert') {
        const alertData = msg.data as SecurityAlert;
        setAlerts((prev) => [alertData, ...prev.slice(0, 49)]); // keep last 50 alerts
        
        // Trigger red warning overlay flash on the dashboard
        setIsAlertFlashing(true);
        setTimeout(() => setIsAlertFlashing(false), 800);

        setMetrics((prev) => ({
          ...prev,
          total_threats: prev.total_threats + 1,
          blocked_requests: prev.blocked_requests + 1
        }));
      }
    };
  };

  // REST Call to dynamically update Go Gateway rate limits
  const applyRateLimitConfig = async () => {
    setIsUpdatingConfig(true);
    setConfigToast(null);
    try {
      const res = await fetch('http://localhost:8080/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capacity, refill_rate: refillRate }),
      });
      if (res.ok) {
        setConfigToast("Success: Limiter config updated!");
      } else {
        setConfigToast("Error: Failed to update gateway.");
      }
    } catch (err) {
      setConfigToast("Error: Gateway unreachable.");
    } finally {
      setIsUpdatingConfig(false);
      setTimeout(() => setConfigToast(null), 3000);
    }
  };

  // Simulators: normal, ddos, sql injection
  const runSimulation = (type: 'normal' | 'ddos' | 'sqli') => {
    stopSimulation();
    setSimType(type);
    setSimCounter(0);

    const endpoints = ['/api/users', '/api/products', '/api/payments'];
    // Random IP generator for simulations to show distinct clients
    const getRandomIP = () => {
      if (type === 'sqli') return '192.168.10.99'; // static IP to see WAF ban happen on one IP
      const octet1 = Math.floor(Math.random() * 220) + 1;
      const octet2 = Math.floor(Math.random() * 254);
      return `${octet1}.15.89.${octet2}`;
    };

    let intervalMs = 800; // Normal traffic: ~1 req/s
    if (type === 'ddos') intervalMs = 25; // DDoS: 40 reqs/s
    if (type === 'sqli') intervalMs = 1200; // Attack logs: slow & targeted

    simIntervalRef.current = setInterval(async () => {
      setSimCounter((c) => c + 1);
      const ip = getRandomIP();

      let url = `http://localhost:8080${endpoints[Math.floor(Math.random() * endpoints.length)]}`;
      let method = 'GET';
      let body: string | undefined = undefined;

      if (type === 'sqli') {
        url = 'http://localhost:8080/api/login';
        method = 'POST';
        const payloads = [
          JSON.stringify({ username: "admin", password: "' OR '1'='1" }),
          JSON.stringify({ username: "admin", password: "' UNION SELECT NULL, NULL--" }),
          JSON.stringify({ username: "hacker", password: "'; DROP TABLE users;--" })
        ];
        body = payloads[Math.floor(Math.random() * payloads.length)];
      } else if (Math.random() > 0.7) {
        // Mix in POST requests
        method = 'POST';
        body = JSON.stringify({ amount: 99.99, product_id: 102 });
      }

      try {
        await fetch(url, {
          method,
          headers: { 
            'Content-Type': 'application/json',
            'X-Forwarded-For': ip
          },
          body
        });
      } catch (err) {
        // fetch fails are expected if browser blocks rate-limited network pipelines or proxy is down
      }
    }, intervalMs);
  };

  const stopSimulation = () => {
    if (simIntervalRef.current) {
      clearInterval(simIntervalRef.current);
    }
    setSimType(null);
  };

  // Helper to draw custom SVG Line Chart
  const renderSvgLineChart = () => {
    const width = 500;
    const height = 130;
    const padding = 15;
    const chartWidth = width - padding * 2;
    const chartHeight = height - padding * 2;
    
    const maxVal = Math.max(...rpsHistory, 5); // default ceiling of 5
    
    // Generate SVG path coordinates
    const points = rpsHistory.map((val, idx) => {
      const x = padding + (idx / (rpsHistory.length - 1)) * chartWidth;
      const y = padding + chartHeight - (val / maxVal) * chartHeight;
      return { x, y };
    });

    const pathD = points.reduce((acc, p, idx) => {
      return idx === 0 ? `M ${p.x} ${p.y}` : `${acc} L ${p.x} ${p.y}`;
    }, "");

    // Path for filled gradient below the line
    const areaD = points.length > 0 
      ? `${pathD} L ${points[points.length - 1].x} ${height - padding} L ${points[0].x} ${height - padding} Z`
      : "";

    return (
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height}>
        <defs>
          <linearGradient id="chartGradient" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#00f0ff" stopOpacity="0.3" />
            <stop offset="100%" stopColor="#00f0ff" stopOpacity="0.0" />
          </linearGradient>
        </defs>
        {/* Grid lines */}
        <line x1={padding} y1={padding} x2={width-padding} y2={padding} stroke="rgba(255,255,255,0.05)" strokeDasharray="3" />
        <line x1={padding} y1={padding + chartHeight/2} x2={width-padding} y2={padding + chartHeight/2} stroke="rgba(255,255,255,0.05)" strokeDasharray="3" />
        <line x1={padding} y1={height-padding} x2={width-padding} y2={height-padding} stroke="rgba(255,255,255,0.1)" />

        {/* Shaded Area */}
        {areaD && <path d={areaD} fill="url(#chartGradient)" />}
        
        {/* Glowing Line */}
        {pathD && <path d={pathD} fill="none" stroke="#00f0ff" strokeWidth="2.5" strokeLinecap="round" style={{ filter: 'drop-shadow(0px 0px 4px rgba(0,240,255,0.5))' }} />}
        
        {/* Data points */}
        {points.map((p, idx) => (
          <circle key={idx} cx={p.x} cy={p.y} r="2.5" fill="#00f0ff" opacity={rpsHistory[idx] > 0 ? 1 : 0.2} />
        ))}
      </svg>
    );
  };

  // Success rate calculator
  const successRate = metrics.total_requests > 0 
    ? ((metrics.success_requests / metrics.total_requests) * 100).toFixed(1)
    : "100.0";

  return (
    <div className="dashboard-container">
      {/* Alert Warning Pulse Overlay */}
      {isAlertFlashing && <div className="alert-indicator" />}

      {/* HEADER SECTION */}
      <header className="dashboard-header">
        <div className="logo-section">
          <h1>
            TinyCloud <span className="logo-badge">EDGE PROXY</span>
          </h1>
          <p style={{ color: 'var(--color-text-secondary)', fontSize: '0.85rem', marginTop: '0.25rem' }}>
            Distributed WAF Ingress & Real-time Threat Analysis Console
          </p>
        </div>
        <div style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
          <div className="header-status" style={wsStatus !== 'connected' ? { color: 'var(--color-red)', background: 'rgba(255,0,60,0.05)', borderColor: 'rgba(255,0,60,0.2)' } : {}}>
            <span className="status-dot" style={wsStatus !== 'connected' ? { backgroundColor: 'var(--color-red)', boxShadow: 'var(--glow-red)', animationName: 'pulse' } : {}} />
            {wsStatus === 'connected' ? 'GATEWAY ENGINE ONLINE' : wsStatus === 'connecting' ? 'CONNECTING TELEMETRY...' : 'ENGINE OFFLINE (RETRIES)'}
          </div>
        </div>
      </header>

      {/* METRIC COUNTER ROW */}
      <section className="metrics-row">
        <div className="metric-card">
          <div className="metric-label">Total Requests</div>
          <div className="metric-value cyan">{metrics.total_requests.toLocaleString()}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Blocked (Rate/WAF)</div>
          <div className="metric-value red">{metrics.blocked_requests.toLocaleString()}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Success Rate</div>
          <div className="metric-value green">{successRate}%</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">WAF Alerts Blocked</div>
          <div className="metric-value yellow">{metrics.total_threats.toLocaleString()}</div>
        </div>
      </section>

      {/* MAIN DASHBOARD PANEL GRID */}
      <main className="dashboard-grid">
        
        {/* LEFT COLUMN: Real-Time Traffic & Rate Limit Controls */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
          
          {/* Real-time Traffic Graph */}
          <div className="panel">
            <h2 className="panel-title">
              <Activity size={18} color="var(--color-cyan)" /> Live Throughput (RPS)
            </h2>
            <div style={{ padding: '0.5rem 0' }}>
              {renderSvgLineChart()}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: 'var(--color-text-secondary)', padding: '0 0.5rem' }}>
              <span>-20s</span>
              <span>-10s</span>
              <span>Now</span>
            </div>
          </div>

          {/* Rate Limiting Configuration (Dynamic Updates) */}
          <div className="panel">
            <h2 className="panel-title">
              <Settings size={18} color="var(--color-cyan)" /> Dynamic Rule Engine (Token Bucket)
            </h2>
            <div className="controls-grid">
              <div className="control-group">
                <label>Bucket Capacity</label>
                <div className="slider-container">
                  <input 
                    type="range" 
                    min="5" 
                    max="100" 
                    value={capacity} 
                    onChange={(e) => setCapacity(parseInt(e.target.value))} 
                  />
                  <span className="slider-value">{capacity} r</span>
                </div>
                <span style={{ fontSize: '0.7rem', color: 'var(--color-text-secondary)' }}>Maximum burst requests allowed</span>
              </div>
              <div className="control-group">
                <label>Refill Rate (per sec)</label>
                <div className="slider-container">
                  <input 
                    type="range" 
                    min="1" 
                    max="50" 
                    value={refillRate} 
                    onChange={(e) => setRefillRate(parseInt(e.target.value))} 
                  />
                  <span className="slider-value">{refillRate} /s</span>
                </div>
                <span style={{ fontSize: '0.7rem', color: 'var(--color-text-secondary)' }}>Tokens refilled per second</span>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '1.25rem' }}>
              <button 
                className="btn btn-cyan" 
                onClick={applyRateLimitConfig}
                disabled={isUpdatingConfig}
                style={{ width: '150px' }}
              >
                {isUpdatingConfig ? <RefreshCw className="animate-spin" size={14} /> : <Sliders size={14} />} 
                Apply Config
              </button>
              {configToast && (
                <span style={{ 
                  color: configToast.includes('Success') ? 'var(--color-green)' : 'var(--color-red)',
                  fontSize: '0.85rem',
                  fontFamily: 'var(--font-mono)' 
                }}>
                  {configToast}
                </span>
              )}
            </div>
          </div>

          {/* Traffic Simulator Panel */}
          <div className="panel">
            <h2 className="panel-title">
              <Play size={18} color="var(--color-cyan)" /> Real-Time Traffic Generator
            </h2>
            <p style={{ fontSize: '0.85rem', color: 'var(--color-text-secondary)', marginBottom: '1rem' }}>
              Simulate distinct clients sending requests. Watch the Ingress Gateway evaluate WAF signatures and Token Bucket bounds in real time.
            </p>
            
            <div className="simulator-actions">
              <button 
                className={`btn btn-cyan ${simType === 'normal' ? 'active-sim' : ''}`}
                onClick={() => runSimulation('normal')}
                disabled={simType === 'normal'}
                style={simType === 'normal' ? { background: 'rgba(0, 240, 255, 0.2)' } : {}}
              >
                <Zap size={14} /> Clean Traffic
              </button>
              <button 
                className={`btn btn-yellow ${simType === 'ddos' ? 'active-sim' : ''}`}
                onClick={() => runSimulation('ddos')}
                disabled={simType === 'ddos'}
                style={simType === 'ddos' ? { background: 'rgba(255, 183, 0, 0.2)' } : {}}
              >
                <Activity size={14} /> DDoS Attack
              </button>
              <button 
                className={`btn btn-red ${simType === 'sqli' ? 'active-sim' : ''}`}
                onClick={() => runSimulation('sqli')}
                disabled={simType === 'sqli'}
                style={simType === 'sqli' ? { background: 'rgba(255, 0, 60, 0.2)' } : {}}
              >
                <Skull size={14} /> SQL Injection
              </button>
            </div>

            {simType && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '1.25rem', padding: '0.5rem', background: 'rgba(255,255,255,0.02)', borderRadius: '4px', border: '1px solid rgba(255,255,255,0.05)' }}>
                <span style={{ fontSize: '0.85rem', fontFamily: 'var(--font-mono)' }}>
                  Simulator: <strong style={{ color: 'var(--color-cyan)' }}>{simType.toUpperCase()}</strong> ({simCounter} sent)
                </span>
                <button className="btn" style={{ padding: '0.25rem 0.75rem', fontSize: '0.75rem', borderColor: 'var(--color-red)', color: 'var(--color-red)' }} onClick={stopSimulation}>
                  Stop Sim
                </button>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT COLUMN: Log Feed Terminal & Security Alerts */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
          
          {/* Security Alert Console */}
          <div className="panel alert-border">
            <h2 className="panel-title" style={{ color: 'var(--color-red)' }}>
              <ShieldAlert size={18} color="var(--color-red)" /> WAF Intrusion Prevention Logs
            </h2>
            <div className="terminal-container" style={{ height: '170px' }}>
              {alerts.length === 0 ? (
                <div style={{ color: 'var(--color-text-secondary)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                  <Shield size={32} style={{ opacity: 0.2, marginBottom: '0.5rem' }} />
                  <span>No security intrusions detected. WAF active.</span>
                </div>
              ) : (
                alerts.map((a, i) => (
                  <div key={i} className="term-alert">
                    [ATTACK DETECTED] {a.timestamp.substring(11, 19)} - Threat: {a.threat} | Src IP: {a.ip} ({a.country}) | Route: {a.path}
                    <div style={{ fontSize: '0.75rem', opacity: 0.8, marginTop: '0.15rem', overflowX: 'auto', whiteSpace: 'nowrap' }}>
                      Payload: {a.payload} | Action: <strong style={{ color: '#fff' }}>{a.action}</strong>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* General Log Feed Terminal */}
          <div className="panel">
            <h2 className="panel-title">
              <Terminal size={18} color="var(--color-cyan)" /> Live Gateway Access Logs (Kafka-backed)
            </h2>
            <div className="terminal-container">
              {logs.length === 0 ? (
                <div style={{ color: 'var(--color-text-secondary)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                  <Database size={32} style={{ opacity: 0.2, marginBottom: '0.5rem' }} />
                  <span>Waiting for traffic log events from Kafka topic...</span>
                </div>
              ) : (
                logs.map((log, index) => (
                  <div key={index} className="terminal-line">
                    <span className="term-time">{log.timestamp.substring(11, 19)}</span>
                    <span className="term-geo">{log.country}</span>
                    <span style={{ color: 'var(--color-text-secondary)' }}>{log.ip}</span>
                    <span className="term-method">{log.method}</span>
                    <span className="term-path" style={log.blocked ? { color: 'var(--color-red)' } : {}}>{log.path}</span>
                    <span className={`term-status ${log.blocked ? 'term-status s429' : log.status < 300 ? 'term-status s2xx' : 'term-status s4xx'}`}>
                      {log.blocked ? 'BLOCKED' : log.status}
                    </span>
                    <span className="term-latency">{log.latency_ms}ms</span>
                  </div>
                ))
              )}
              <div ref={logTerminalEndRef} />
            </div>
          </div>

          {/* Geo Distribution Stats */}
          <div className="panel">
            <h2 className="panel-title">
              <Globe size={18} color="var(--color-cyan)" /> Regional Ingress Distribution
            </h2>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
              {Object.keys(geoDistribution).length === 0 ? (
                <span style={{ color: 'var(--color-text-secondary)', fontSize: '0.85rem' }}>No geographical data recorded yet.</span>
              ) : (
                Object.entries(geoDistribution).map(([country, count]) => (
                  <div key={country} style={{ 
                    background: 'rgba(255,255,255,0.02)', 
                    border: '1px solid rgba(0,240,255,0.15)', 
                    borderRadius: '4px', 
                    padding: '0.35rem 0.6rem',
                    fontSize: '0.8rem',
                    fontFamily: 'var(--font-mono)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.4rem'
                  }}>
                    <strong style={{ color: 'var(--color-cyan)' }}>{country}</strong>: {count} reqs
                  </div>
                ))
              )}
            </div>
          </div>

        </div>

      </main>

      {/* FOOTER */}
      <footer style={{ marginTop: '3rem', textAlign: 'center', borderTop: '1px solid rgba(255,255,255,0.05)', padding: '1.5rem', fontSize: '0.8rem', color: 'var(--color-text-secondary)' }}>
        <p>TinyCloud Security Edge Proxy — paired with Redis state management and Apache Kafka telemetry pipelines.</p>
        <p style={{ marginTop: '0.25rem', fontFamily: 'var(--font-mono)', fontSize: '0.75rem' }}>Built as an advanced SDE Showcase project.</p>
      </footer>
    </div>
  );
}
