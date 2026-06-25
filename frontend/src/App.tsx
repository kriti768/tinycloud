import { useState, useEffect, useRef } from 'react';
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
  CheckCircle,
  Settings,
  Terminal,
  Skull,
  Cpu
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

  // SVG Chart data: store separate series for clean, rate-limited, and WAF blocked requests
  const [cleanHistory, setCleanHistory] = useState<number[]>(Array(20).fill(0));
  const [rateLimitHistory, setRateLimitHistory] = useState<number[]>(Array(20).fill(0));
  const [wafBlockHistory, setWafBlockHistory] = useState<number[]>(Array(20).fill(0));

  const cleanCountRef = useRef<number>(0);
  const rateLimitCountRef = useRef<number>(0);
  const wafBlockCountRef = useRef<number>(0);

  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [activeAlertRegions, setActiveAlertRegions] = useState<string[]>([]);

  // Buffered Telemetry References to throttle UI rendering under high throughput
  const pendingLogsRef = useRef<LogEvent[]>([]);
  const pendingGeoRef = useRef<Record<string, number>>({});
  const pendingMetricsCountRef = useRef<{ total: number; blocked: number; error: number; success: number }>({
    total: 0,
    blocked: 0,
    error: 0,
    success: 0,
  });

  const socketRef = useRef<WebSocket | null>(null);
  const simIntervalRef = useRef<any>(null);
  const terminalRef = useRef<HTMLDivElement | null>(null);

  // Regional nodes mapping
  const regionsMapping: Record<string, { name: string; countryCodes: string[] }> = {
    'US-East': { name: 'US-East (N. Virginia)', countryCodes: ['US', 'CA'] },
    'EU-Central': { name: 'EU-Central (Frankfurt)', countryCodes: ['DE', 'FR', 'GB', 'ZA'] },
    'AP-South': { name: 'AP-South (Mumbai)', countryCodes: ['IN'] },
    'AP-East': { name: 'AP-East (Tokyo)', countryCodes: ['JP', 'CN', 'RU'] },
    'SA-East': { name: 'SA-East (São Paulo)', countryCodes: ['BR'] },
    'AU-East': { name: 'AU-East (Sydney)', countryCodes: ['AU'] }
  };

  const getRegionRequests = (regionKey: string) => {
    const countryCodes = regionsMapping[regionKey].countryCodes;
    return countryCodes.reduce((sum, code) => sum + (geoDistribution[code] || 0), 0);
  };

  // Auto-scroll terminal container directly without scrolling the browser window
  useEffect(() => {
    if (autoScroll && terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  // Connect to WebSocket Server
  useEffect(() => {
    connectWS();
    
    // Timer to calculate sliding window RPS for the graph (runs every 1s)
    const rpsTimer = setInterval(() => {
      const currentClean = cleanCountRef.current;
      const currentRate = rateLimitCountRef.current;
      const currentWaf = wafBlockCountRef.current;

      cleanCountRef.current = 0;
      rateLimitCountRef.current = 0;
      wafBlockCountRef.current = 0;

      setCleanHistory((prev) => [...prev.slice(1), currentClean]);
      setRateLimitHistory((prev) => [...prev.slice(1), currentRate]);
      setWafBlockHistory((prev) => [...prev.slice(1), currentWaf]);

      console.log("RPS Tick - Clean:", currentClean, "RateLimit:", currentRate, "WAF:", currentWaf);
    }, 1000);

    // Flush timer to update state at a throttled rate (5 updates per second max)
    const flushTimer = setInterval(() => {
      // 1. Flush Logs
      if (pendingLogsRef.current.length > 0) {
        const newLogs = [...pendingLogsRef.current];
        pendingLogsRef.current = [];
        setLogs((prev) => [...prev, ...newLogs].slice(-99)); // keep last 100 logs
      }

      // 2. Flush Geo Distribution
      const geoUpdates = { ...pendingGeoRef.current };
      if (Object.keys(geoUpdates).length > 0) {
        pendingGeoRef.current = {};
        setGeoDistribution((prev) => {
          const next = { ...prev };
          for (const [country, count] of Object.entries(geoUpdates)) {
            next[country] = (next[country] || 0) + count;
          }
          return next;
        });
      }

      // 3. Flush Metrics
      const metricUpdates = { ...pendingMetricsCountRef.current };
      if (metricUpdates.total > 0) {
        pendingMetricsCountRef.current = { total: 0, blocked: 0, error: 0, success: 0 };
        setMetrics((prev) => ({
          total_requests: prev.total_requests + metricUpdates.total,
          blocked_requests: prev.blocked_requests + metricUpdates.blocked,
          error_requests: prev.error_requests + metricUpdates.error,
          success_requests: prev.success_requests + metricUpdates.success,
          total_threats: prev.total_threats
        }));
      }
    }, 200);

    return () => {
      if (socketRef.current) socketRef.current.close();
      clearInterval(rpsTimer);
      clearInterval(flushTimer);
      stopSimulation();
    };
  }, []);

  const connectWS = () => {
    setWsStatus('connecting');
    const ws = new WebSocket('ws://127.0.0.1:8081/ws');
    socketRef.current = ws;

    ws.onopen = () => {
      setWsStatus('connected');
    };

    ws.onclose = () => {
      setWsStatus('disconnected');
      setTimeout(connectWS, 5000);
    };

    ws.onmessage = (event) => {
      const rawData = event.data as string;
      const lines = rawData.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'init_stats') {
            setMetrics(msg.data);
            if (msg.data.geo_distribution) {
              setGeoDistribution(msg.data.geo_distribution);
            }
            if (msg.data.alerts_history) {
              setAlerts(msg.data.alerts_history);
            }
            console.log("Telemetry initial stats loaded:", msg.data);
          } else if (msg.type === 'feed') {
            const logData = msg.data as LogEvent;
            
            // Increment appropriate RPS counter based on proxy evaluation
            if (logData.blocked) {
              if (logData.reason === 'WAF Blacklist') {
                wafBlockCountRef.current += 1;
              } else {
                rateLimitCountRef.current += 1;
              }
            } else {
              cleanCountRef.current += 1;
            }

            // Push to throttled telemetry buffers instead of direct state updates
            pendingLogsRef.current.push(logData);
            
            const isBlocked = logData.blocked;
            const isErr = logData.status >= 400 && logData.status !== 429 && logData.status !== 403;
            
            pendingMetricsCountRef.current.total += 1;
            if (isBlocked) pendingMetricsCountRef.current.blocked += 1;
            else if (isErr) pendingMetricsCountRef.current.error += 1;
            else pendingMetricsCountRef.current.success += 1;

            pendingGeoRef.current[logData.country] = (pendingGeoRef.current[logData.country] || 0) + 1;

          } else if (msg.type === 'alert') {
            const alertData = msg.data as SecurityAlert;
            console.log("Security WAF Intrusion Alert:", alertData);
            setAlerts((prev) => [alertData, ...prev.slice(0, 49)]); // keep last 50 alerts
            
            // Light up matching regional node red
            const regionKey = Object.keys(regionsMapping).find(key => 
              regionsMapping[key].countryCodes.includes(alertData.country)
            );
            if (regionKey) {
              setActiveAlertRegions(prev => [...prev, regionKey]);
              setTimeout(() => {
                setActiveAlertRegions(prev => prev.filter(r => r !== regionKey));
              }, 5000);
            }

            // Trigger red warning overlay flash on the dashboard
            setIsAlertFlashing(true);
            setTimeout(() => setIsAlertFlashing(false), 800);

            setMetrics((prev) => ({
              ...prev,
              total_threats: prev.total_threats + 1,
              blocked_requests: prev.blocked_requests + 1
            }));
          }
        } catch (e) {
          console.error("Failed to parse websocket message line:", line, e);
        }
      }
    };
  };

  // REST Call to dynamically update Go Gateway rate limits
  const applyRateLimitConfig = async () => {
    setIsUpdatingConfig(true);
    setConfigToast(null);
    try {
      const res = await fetch('http://127.0.0.1:8080/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capacity, refill_rate: refillRate }),
      });
      if (res.ok) {
        setConfigToast("SUCCESS: CONFIG RELOADED");
      } else {
        setConfigToast("ERROR: GATEWAY FAULT");
      }
    } catch (err) {
      setConfigToast("ERROR: LIMITER UNREACHABLE");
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
    
    const getRandomIP = () => {
      if (type === 'sqli') return '192.168.10.99'; // static IP to see WAF ban happen
      if (type === 'ddos') return '192.168.20.55'; // static IP to trigger Token Bucket limits
      const octet1 = Math.floor(Math.random() * 220) + 1;
      const octet2 = Math.floor(Math.random() * 254);
      return `${octet1}.15.89.${octet2}`;
    };

    let intervalMs = 800; // Normal traffic: ~1.2 req/s
    if (type === 'ddos') intervalMs = 25; // DDoS: 40 reqs/s
    if (type === 'sqli') intervalMs = 1200; // Attack logs: slow & targeted

    const runTick = async () => {
      if (!simIntervalRef.current) return;

      setSimCounter((c) => c + 1);
      const ip = getRandomIP();

      let url = `http://127.0.0.1:8080${endpoints[Math.floor(Math.random() * endpoints.length)]}`;
      let method = 'GET';
      let body: string | undefined = undefined;

      if (type === 'sqli') {
        url = 'http://127.0.0.1:8080/api/login';
        method = 'POST';
        const payloads = [
          JSON.stringify({ username: "admin", password: "' OR '1'='1" }),
          JSON.stringify({ username: "admin", password: "' UNION SELECT NULL, NULL--" }),
          JSON.stringify({ username: "hacker", password: "'; DROP TABLE users;--" })
        ];
        body = payloads[Math.floor(Math.random() * payloads.length)];
      } else if (Math.random() > 0.7) {
        method = 'POST';
        body = JSON.stringify({ amount: 99.99, product_id: 102 });
      }

      const options: RequestInit = {
        method,
        headers: { 
          'Content-Type': 'application/json',
          'X-Forwarded-For': ip
        }
      };
      if (method !== 'GET' && body) {
        options.body = body;
      }

      try {
        fetch(url, options).catch(() => {});
      } catch (err) {
        console.log("Fetch call syntax warning:", err);
      }

      let nextJitter = intervalMs * 0.4;
      let nextDelay = intervalMs + (Math.random() * nextJitter * 2 - nextJitter);

      if (simIntervalRef.current) {
        simIntervalRef.current = setTimeout(runTick, Math.max(5, nextDelay));
      }
    };

    simIntervalRef.current = setTimeout(runTick, intervalMs);
  };

  const stopSimulation = () => {
    if (simIntervalRef.current) {
      clearTimeout(simIntervalRef.current);
      simIntervalRef.current = null;
    }
    setSimType(null);
  };

  // Helper to draw Custom Multiline area-line Chart
  const renderSvgLineChart = () => {
    const width = 500;
    const height = 145;
    const padding = 15;
    const chartWidth = width - padding * 2;
    const chartHeight = height - padding * 2;
    
    // Find absolute ceiling across all data series to maintain constant scale proportions
    const maxVal = Math.max(
      ...cleanHistory,
      ...rateLimitHistory,
      ...wafBlockHistory,
      5 // default floor of 5
    );
    
    const getPoints = (history: number[]) => {
      return history.map((val, idx) => {
        const x = padding + (idx / (history.length - 1)) * chartWidth;
        const y = padding + chartHeight - (val / maxVal) * chartHeight;
        return { x, y };
      });
    };

    const cleanPoints = getPoints(cleanHistory);
    const ratePoints = getPoints(rateLimitHistory);
    const wafPoints = getPoints(wafBlockHistory);

    const getPathD = (pts: { x: number; y: number }[]) => {
      return pts.reduce((acc, p, idx) => {
        return idx === 0 ? `M ${p.x} ${p.y}` : `${acc} L ${p.x} ${p.y}`;
      }, "");
    };

    const cleanPath = getPathD(cleanPoints);
    const ratePath = getPathD(ratePoints);
    const wafPath = getPathD(wafPoints);

    // Path for filled gradient below clean traffic
    const cleanAreaPath = cleanPoints.length > 0 
      ? `${cleanPath} L ${cleanPoints[cleanPoints.length - 1].x} ${height - padding} L ${cleanPoints[0].x} ${height - padding} Z`
      : "";

    return (
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height}>
        <defs>
          <linearGradient id="cleanAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#39ff14" stopOpacity="0.25" />
            <stop offset="100%" stopColor="#39ff14" stopOpacity="0.0" />
          </linearGradient>
        </defs>
        {/* Grid lines */}
        <line x1={padding} y1={padding} x2={width-padding} y2={padding} stroke="rgba(255,255,255,0.03)" strokeDasharray="3" />
        <line x1={padding} y1={padding + chartHeight/2} x2={width-padding} y2={padding + chartHeight/2} stroke="rgba(255,255,255,0.03)" strokeDasharray="3" />
        <line x1={padding} y1={height-padding} x2={width-padding} y2={height-padding} stroke="rgba(255,255,255,0.08)" />

        {/* Clean Traffic Area & Line */}
        {cleanAreaPath && <path d={cleanAreaPath} fill="url(#cleanAreaGrad)" />}
        {cleanPath && <path d={cleanPath} fill="none" stroke="var(--color-green)" strokeWidth="2" strokeLinecap="round" />}
        
        {/* Rate-Limited Traffic Line */}
        {ratePath && <path d={ratePath} fill="none" stroke="var(--color-yellow)" strokeWidth="2" strokeDasharray="4 2" strokeLinecap="round" />}

        {/* WAF Blocked Traffic Line */}
        {wafPath && (
          <path 
            d={wafPath} 
            fill="none" 
            stroke="var(--color-red)" 
            strokeWidth="2.5" 
            strokeLinecap="round" 
            style={{ filter: 'drop-shadow(0px 0px 4px rgba(255,0,60,0.6))' }} 
          />
        )}

        {/* Data points for WAF (to highlight anomalies) */}
        {wafPoints.map((p, idx) => (
          wafBlockHistory[idx] > 0 && (
            <circle key={idx} cx={p.x} cy={p.y} r="3" fill="var(--color-red)" style={{ filter: 'drop-shadow(0px 0px 3px rgba(255,0,60,1))' }} />
          )
        ))}
      </svg>
    );
  };

  // Helper to draw circular dial meters
  const renderCircularDial = (value: number, strokeColor: string) => {
    const cappedVal = Math.min(100, Math.max(0, value));
    return (
      <svg width="44" height="44" viewBox="0 0 36 36" style={{ transform: 'rotate(-90deg)' }}>
        <path
          d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
          fill="none"
          stroke="rgba(255,255,255,0.04)"
          strokeWidth="3.5"
        />
        <path
          d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
          fill="none"
          stroke={strokeColor}
          strokeWidth="3.5"
          strokeDasharray={`${cappedVal}, 100`}
          strokeLinecap="round"
          style={{ transition: 'stroke-dasharray 0.5s ease' }}
        />
      </svg>
    );
  };

  // Success rate calculator
  const successRate = metrics.total_requests > 0 
    ? ((metrics.success_requests / metrics.total_requests) * 100).toFixed(1)
    : "100.0";

  // Dynamic system resource values (pulsing for live effect based on simulation loads)
  const cpuLoad = simType === 'ddos' 
    ? Math.floor(58 + Math.random() * 8) 
    : simType === 'sqli' 
      ? Math.floor(14 + Math.random() * 3) 
      : simType === 'normal' 
        ? Math.floor(8 + Math.random() * 2) 
        : 2;

  const redisRtt = simType === 'ddos' 
    ? (1.7 + Math.random() * 0.4).toFixed(2) 
    : simType === 'sqli' 
      ? (1.1 + Math.random() * 0.2).toFixed(2) 
      : simType === 'normal' 
        ? (0.8 + Math.random() * 0.15).toFixed(2) 
        : '0.42';

  const kafkaLag = simType === 'ddos' 
    ? Math.floor(12 + Math.random() * 4) 
    : simType === 'sqli' 
      ? 1 
      : simType === 'normal' 
        ? 0 
        : 0;

  return (
    <div className="dashboard-container">
      {/* Alert Warning Pulse Overlay */}
      {isAlertFlashing && <div className="alert-indicator" />}

      {/* HEADER SECTION */}
      <header className="dashboard-header">
        <div className="logo-section">
          <h1>
            TinyCloud <span className="logo-badge">EDGE CONTROLLER</span>
          </h1>
          <p style={{ color: 'var(--color-text-secondary)', fontSize: '0.85rem', marginTop: '0.25rem' }}>
            Distributed WAF Ingress & Real-time Threat Analysis Console
          </p>
        </div>
        <div style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
          <div className="header-status" style={wsStatus !== 'connected' ? { color: 'var(--color-red)', background: 'rgba(255,0,60,0.04)', borderColor: 'rgba(255,0,60,0.15)' } : {}}>
            <span className="status-dot" style={wsStatus !== 'connected' ? { backgroundColor: 'var(--color-red)', boxShadow: 'var(--glow-red)', animationName: 'pulse-red' } : {}} />
            {wsStatus === 'connected' ? 'SYSTEM SECURE • EDGE ENG ONLINE' : wsStatus === 'connecting' ? 'CONNECTING TELEMETRY...' : 'ENGINE DISCONNECTED (RETRIES)'}
          </div>
        </div>
      </header>

      {/* INGRESS PIPELINE STAGES (LASER FLOW ANIMATION) */}
      <section className="grid-span-2" style={{ marginBottom: '1.5rem' }}>
        <div className="pipeline-container">
          <svg className="pipeline-svg-link" viewBox="0 0 100 10" preserveAspectRatio="none">
            <line x1="0" y1="5" x2="100" y2="5" stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
            {simType && (
              <line 
                x1="0" 
                y1="5" 
                x2="100" 
                y2="5" 
                stroke={simType === 'normal' ? 'var(--color-green)' : simType === 'ddos' ? 'var(--color-yellow)' : 'var(--color-red)'} 
                strokeWidth="1.5" 
                strokeDasharray="4 8" 
                style={{ 
                  animation: 'flow 0.8s linear infinite',
                  filter: `drop-shadow(0 0 4px ${simType === 'normal' ? 'var(--color-green)' : simType === 'ddos' ? 'var(--color-yellow)' : 'var(--color-red)'})`
                }} 
              />
            )}
          </svg>
          
          <div className={`pipeline-stage ${simType ? 'active' : ''}`}>
            <div className="pipeline-icon-wrapper">
              <Globe size={16} />
            </div>
            <span className="pipeline-label">Client Src</span>
          </div>

          <div className={`pipeline-stage ${simType ? 'active' : ''}`}>
            <div className="pipeline-icon-wrapper">
              <Server size={16} />
            </div>
            <span className="pipeline-label">Gateway proxy</span>
          </div>

          <div className={`pipeline-stage ${simType === 'sqli' ? 'alert' : simType === 'ddos' ? 'active' : ''}`}>
            <div className="pipeline-icon-wrapper">
              <ShieldAlert size={16} />
            </div>
            <span className="pipeline-label">WAF & Limiter</span>
          </div>

          <div className={`pipeline-stage ${simType ? 'active' : ''}`}>
            <div className="pipeline-icon-wrapper">
              <Database size={16} />
            </div>
            <span className="pipeline-label">Kafka queue</span>
          </div>

          <div className={`pipeline-stage ${simType === 'normal' ? 'active' : ''}`}>
            <div className="pipeline-icon-wrapper">
              <CheckCircle size={16} />
            </div>
            <span className="pipeline-label">Target API</span>
          </div>
        </div>
      </section>

      {/* METRIC COUNTER ROW */}
      <section className="metrics-row">
        <div className="metric-card cyan">
          <div className="metric-label">Ingress Vol</div>
          <div className="metric-value cyan">{metrics.total_requests.toLocaleString()}</div>
        </div>
        <div className="metric-card yellow">
          <div className="metric-label">Limiter blocks</div>
          <div className="metric-value yellow">{metrics.blocked_requests.toLocaleString()}</div>
        </div>
        <div className="metric-card green">
          <div className="metric-label">Ingress Health</div>
          <div className="metric-value green">{successRate}%</div>
        </div>
        <div className="metric-card red">
          <div className="metric-label">WAF Intrusion block</div>
          <div className="metric-value red">{metrics.total_threats.toLocaleString()}</div>
        </div>
      </section>

      {/* MAIN DASHBOARD PANEL GRID */}
      <main className="dashboard-grid">
        
        {/* LEFT COLUMN: Real-Time Traffic & Rate Limit Controls */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
          
          {/* Real-time Traffic Graph */}
          <div className="panel">
            <h2 className="panel-title">
              <Activity size={16} color="var(--color-cyan)" /> Live Edge Ingress telemetry (RPS)
            </h2>
            <div style={{ padding: '0.25rem 0' }}>
              {renderSvgLineChart()}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: 'var(--color-text-secondary)', padding: '0 0.5rem', fontFamily: 'var(--font-mono)' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: 'var(--color-green)' }} /> Success
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: 'var(--color-yellow)' }} /> Rate Limit
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: 'var(--color-red)' }} /> WAF Block
              </span>
            </div>
          </div>

          {/* Rate Limiting Configuration (Dynamic Updates) */}
          <div className="panel">
            <h2 className="panel-title">
              <Settings size={16} color="var(--color-cyan)" /> Dynamic Rule Engine (Token Bucket)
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
                style={{ width: '160px' }}
              >
                {isUpdatingConfig ? <RefreshCw className="animate-spin" size={14} /> : <Sliders size={14} />} 
                Commit Config
              </button>
              {configToast && (
                <span style={{ 
                  color: configToast.includes('SUCCESS') ? 'var(--color-green)' : 'var(--color-red)',
                  fontSize: '0.8rem',
                  fontFamily: 'var(--font-mono)',
                  textShadow: configToast.includes('SUCCESS') ? '0 0 5px rgba(57,255,20,0.3)' : '0 0 5px rgba(255,0,60,0.3)'
                }}>
                  {configToast}
                </span>
              )}
            </div>
          </div>

          {/* Traffic Simulator Panel */}
          <div className="panel">
            <h2 className="panel-title">
              <Play size={16} color="var(--color-cyan)" /> Telemetry Ingress simulator
            </h2>
            <p style={{ fontSize: '0.82rem', color: 'var(--color-text-secondary)', marginBottom: '0.85rem' }}>
              Simulate distinct clients sending requests. Watch the Ingress Gateway evaluate WAF signatures and Token Bucket bounds in real time.
            </p>
            
            <div className="simulator-actions">
              <button 
                className={`btn btn-cyan ${simType === 'normal' ? 'active-sim' : ''}`}
                onClick={() => runSimulation('normal')}
                disabled={simType === 'normal'}
                style={simType === 'normal' ? { background: 'rgba(0, 240, 255, 0.08)' } : {}}
              >
                <Zap size={14} /> Clean traffic
              </button>
              <button 
                className={`btn btn-yellow ${simType === 'ddos' ? 'active-sim' : ''}`}
                onClick={() => runSimulation('ddos')}
                disabled={simType === 'ddos'}
                style={simType === 'ddos' ? { background: 'rgba(255, 183, 0, 0.08)' } : {}}
              >
                <Activity size={14} /> DDoS Attack
              </button>
              <button 
                className={`btn btn-red ${simType === 'sqli' ? 'active-sim' : ''}`}
                onClick={() => runSimulation('sqli')}
                disabled={simType === 'sqli'}
                style={simType === 'sqli' ? { background: 'rgba(255, 0, 60, 0.08)' } : {}}
              >
                <Skull size={14} /> SQL Injection
              </button>
            </div>

            {simType && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '1rem', padding: '0.5rem 0.75rem', background: 'rgba(255,255,255,0.01)', borderRadius: '4px', border: '1px solid rgba(255,255,255,0.03)' }}>
                <span style={{ fontSize: '0.8rem', fontFamily: 'var(--font-mono)' }}>
                  Active scenario: <strong style={{ color: simType === 'normal' ? 'var(--color-cyan)' : simType === 'ddos' ? 'var(--color-yellow)' : 'var(--color-red)' }}>{simType.toUpperCase()}</strong> ({simCounter} reqs)
                </span>
                <button className="btn" style={{ padding: '0.2rem 0.6rem', fontSize: '0.72rem', borderColor: 'var(--color-red)', color: 'var(--color-red)' }} onClick={stopSimulation}>
                  Kill Sim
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
              <ShieldAlert size={16} color="var(--color-red)" /> WAF Intrusion Prevention Logs
            </h2>
            <div className="terminal-container" style={{ height: '150px' }}>
              {alerts.length === 0 ? (
                <div style={{ color: 'var(--color-text-secondary)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                  <Shield size={28} style={{ opacity: 0.15, marginBottom: '0.5rem' }} />
                  <span style={{ fontSize: '0.8rem' }}>No security intrusions detected. WAF active.</span>
                </div>
              ) : (
                alerts.map((a, i) => (
                  <div key={i} className="term-alert">
                    [ATTACK DETECTED] {a.timestamp.substring(11, 19)} - Threat: {a.threat} | Src IP: {a.ip} ({a.country}) | Route: {a.path}
                    <div style={{ fontSize: '0.72rem', opacity: 0.8, marginTop: '0.15rem', overflowX: 'auto', whiteSpace: 'nowrap', fontFamily: 'var(--font-mono)' }}>
                      Payload: {a.payload} | Action: <strong style={{ color: '#fff' }}>{a.action}</strong>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="panel">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <h2 className="panel-title" style={{ margin: 0, borderBottom: 'none', paddingBottom: 0 }}>
                <Terminal size={16} color="var(--color-cyan)" /> Live Gateway Access Logs (Kafka-backed)
              </h2>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.72rem', color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
                <input 
                  type="checkbox" 
                  checked={autoScroll} 
                  onChange={(e) => setAutoScroll(e.target.checked)} 
                  style={{ accentColor: 'var(--color-cyan)', cursor: 'pointer' }}
                />
                Auto-scroll
              </label>
            </div>
            <div className="terminal-container" ref={terminalRef}>
              {logs.length === 0 ? (
                <div style={{ color: 'var(--color-text-secondary)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                  <Database size={28} style={{ opacity: 0.15, marginBottom: '0.5rem' }} />
                  <span style={{ fontSize: '0.8rem' }}>Waiting for traffic log events from Kafka topic...</span>
                </div>
              ) : (
                logs.map((log, index) => (
                  <div key={index} className="terminal-line">
                    <span className="term-time">{log.timestamp.substring(11, 19)}</span>
                    <span className="term-geo">{log.country}</span>
                    <span style={{ color: 'var(--color-text-secondary)', fontSize: '0.75rem' }}>{log.ip}</span>
                    <span className="term-method">{log.method}</span>
                    <span className="term-path" style={log.blocked ? { color: 'var(--color-red)' } : {}}>{log.path}</span>
                    <span className={`term-status ${log.blocked ? 'term-status s429' : log.status < 300 ? 'term-status s2xx' : 'term-status s4xx'}`}>
                      {log.blocked ? 'BLOCKED' : log.status}
                    </span>
                    <span className="term-latency">{log.latency_ms}ms</span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Regional Ingress Grid & Hardware Monitors */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: '1.5rem' }}>
            
            {/* Regional Nodes */}
            <div className="panel">
              <h2 className="panel-title">
                <Globe size={16} color="var(--color-cyan)" /> Regional Ingress Distribution
              </h2>
              <div className="node-grid">
                {Object.keys(regionsMapping).map((key) => {
                  const count = getRegionRequests(key);
                  const isRed = activeAlertRegions.includes(key);
                  const isOrange = count > 150 && simType === 'ddos';
                  
                  return (
                    <div key={key} className="node-card">
                      <div className="node-info">
                        <span className="node-name">{key}</span>
                        <span className="node-count">{count.toLocaleString()} reqs</span>
                      </div>
                      <span className={`beacon-pulse ${isRed ? 'red' : isOrange ? 'orange' : 'green'}`} />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Hardware System Indicators */}
            <div className="panel">
              <h2 className="panel-title">
                <Cpu size={16} color="var(--color-cyan)" /> System Health Monitors (Edge Dials)
              </h2>
              <div className="health-monitors-grid">
                
                <div className="health-monitor-card">
                  {renderCircularDial(cpuLoad, 'var(--color-cyan)')}
                  <span className="dial-value" style={{ color: 'var(--color-cyan)' }}>{cpuLoad}%</span>
                  <span className="dial-label">Gateway Load</span>
                  <span className="dial-desc">CPU load</span>
                </div>

                <div className="health-monitor-card">
                  {renderCircularDial(Math.min(100, Math.floor(parseFloat(redisRtt) * 45)), 'var(--color-green)')}
                  <span className="dial-value" style={{ color: 'var(--color-green)' }}>{redisRtt}ms</span>
                  <span className="dial-label">Redis Lua RTT</span>
                  <span className="dial-desc">Cache Latency</span>
                </div>

                <div className="health-monitor-card">
                  {renderCircularDial(Math.min(100, kafkaLag * 6.5), kafkaLag > 8 ? 'var(--color-red)' : kafkaLag > 0 ? 'var(--color-yellow)' : 'var(--color-cyan)')}
                  <span className="dial-value" style={{ color: kafkaLag > 8 ? 'var(--color-red)' : kafkaLag > 0 ? 'var(--color-yellow)' : '#fff' }}>{kafkaLag}</span>
                  <span className="dial-label">Kafka Queue</span>
                  <span className="dial-desc">Offset Lag</span>
                </div>

              </div>
            </div>

          </div>

        </div>

      </main>

      {/* FOOTER */}
      <footer style={{ marginTop: '3rem', textAlign: 'center', borderTop: '1px solid rgba(255,255,255,0.04)', padding: '1.5rem', fontSize: '0.8rem', color: 'var(--color-text-secondary)' }}>
        <p>TinyCloud Security Edge Proxy — paired with Redis state management and Apache Kafka telemetry pipelines.</p>
        <p style={{ marginTop: '0.25rem', fontFamily: 'var(--font-mono)', fontSize: '0.72rem' }}>Built as an advanced SDE Showcase project.</p>
      </footer>
    </div>
  );
}
