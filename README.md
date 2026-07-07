# TinyCloud 🌩️ (Distributed API Ingress Gateway & WAF Threat Analysis Engine)

TinyCloud is a high-performance, event-driven Ingress API Gateway, Distributed Rate Limiter, and Web Application Firewall (WAF) threat analysis engine.

It demonstrates production-grade system design concepts, combining a **Go-based reverse proxy gateway** with a **Redis-backed rate limiter**, **Apache Kafka** event pipelines, and a **dynamic security threat scanner** that blocks attackers automatically at the edge.

A fully reactive **React (TypeScript) dashboard** visualizes traffic throughput, request latencies, and security threats in real-time.

---

## 🏗️ Architecture Design

```
                     ┌──────────────────────────────────┐
                     │      React Frontend Client       │
                     └────────────────┬───▲─────────────┘
                                      │   │ WebSockets (Real-time telemetry)
     [Traffic Simulators]             │   │
        HTTP requests                 ▼   │
  ┌────────────────────────┐    ┌─────────┴─────────────┐
  │  Attack Bots & Users   ├───►│     Go API Gateway     │
  └────────────────────────┘    │ (Port 8080 - Docker)  │
                                └────┬──────────┬───────┘
                                     │          │
                     1. Check WAF &  │          │ 2. Ingest request log
                     Rate Limit      ▼          ▼
                             ┌───────────┐  ┌───────────┐
                             │   Redis   │  │   Kafka   │
                             └───────────┘  └─────┬─────┘
                                                  │
                                                  │ 3. Consume logs
                                                  ▼
                                            ┌───────────┐
                                            │ Go Threat │
                                            │ Detector  │
                                            └─────┬─────┘
                                                  │ 4. Block malicious IP
                                                  ▼
                                            ┌───────────┐
                                            │   Redis   │
                                            │ Blacklist │
                                            └───────────┘
```

1. **Ingress Gateway (Go)**: Listens on port `8080`. When a request is received, it queries Redis to check if the IP is blacklisted (WAF block) or rate-limited. If allowed, it forwards the request downstream. It then queues the telemetry metadata asynchronously to Kafka.
2. **Distributed Rate Limiter (Redis Lua)**: Implements the **Token Bucket** algorithm. The check and update operations are executed atomically in Redis via a Lua script to avoid race conditions.
3. **Log Stream (Kafka)**: Decouples log telemetry ingestion from gateway proxying, preventing analytical pipelines from slowing down critical requests.
4. **Threat Detector (Go)**: Consumes gateway request events from Kafka in real time, scans payloads for SQL Injection or Path Traversal regex signatures, and tracks brute force credential stuffing on login paths. If detected, it blacklists the IP in Redis with a Time-To-Live (TTL).
5. **WebSocket Telemetry (Go)**: Listens to Redis pub/sub channels and streams live request metadata and threat warnings directly to the frontend.
6. **Frontend Dashboard (React/TS)**: Beautiful dark-mode UI displaying live metrics, throughput curves, geo distributions, and simulator buttons.

---

## 🛠️ Technology Stack

- **Backend**: Go 1.20 (Standard Library HTTP Server, `httputil.ReverseProxy`, Segmentio Kafka-go client, Go-Redis)
- **Frontend**: React 18, Vite 5, TypeScript, Lucide Icons, Custom SVG Charts
- **Infrastructure**: Apache Kafka (KRaft mode), Redis Stack
- **Deployment**: Docker Compose (multi-stage build)

---

## ⚡ Setup & Run Instructions

Ensure you have **Docker** and **Node.js** installed on your system.

### Step 1: Start Backend Infrastructure & Services
Run the following command from the root directory to download and launch Redis, Kafka, and the Go backend services inside Docker:
```bash
docker-compose up --build -d
```
This spins up:
- **Redis** on port `6379`
- **Kafka** on port `9092`
- **Go Gateway API Proxy** on port `8080`
- **Go WebSocket Telemetry** on port `8081`
- **Go Mock Microservice** on port `8082`

### Step 2: Start React Frontend
In a new terminal window, navigate to the `frontend` folder, install npm packages, and start the development server:
```bash
cd frontend
npm install
npm run dev
```
Open [http://localhost:5173](http://localhost:5173) in your browser.

---

## 🧪 Simulated Intrusions & Scenarios

You can trigger automated traffic simulations directly from the control panel on the dashboard:

1. **Clean Traffic**: Sends normal API requests (`/api/users`, `/api/products`). Requests turn green in the terminal log, showing low latencies.
2. **DDoS Attack**: Floods the gateway at 40 requests per second. The Token Bucket empty threshold is crossed, and requests are rejected with a status **429 (Too Many Requests)**.
3. **SQL Injection Attack**: Sends malicious queries (`username=admin&password=' OR 1=1 --`). The Kafka processor matches the threat signatures, pushes a block command to Redis, and all subsequent traffic from that IP is rejected with **403 (Forbidden)** for 60 seconds.

---

## 🧠 SDE Implementation Masterclass

### 1. Redis Token Bucket Lua Script
To implement rate-limiting atomically across multiple horizontal gateways:
- We track `tokens` and the `last_updated` Unix timestamp for each IP inside a Redis Hash.
- When a request enters, the Lua script calculates the time difference, computes the replenished token count, decrements a token, and returns success.
- Because Redis processes commands sequentially, this eliminates race conditions ("check-then-act") without requiring application locks.

### 2. Non-blocking In-Memory Telemetry Pipelines
- The gateway uses Go's **channel-buffered worker pool pattern**.
- Request telemetry is queued to an internal Go channel (`chan LogEvent`) with a capacity of 10,000.
- A background goroutine reads from this channel, aggregates events, and sends them to Kafka in batches.
- If Kafka slows down or is disconnected, the channel fills. To prevent gateway degradation, additional logs are discarded (`select default`), keeping the core proxying pipeline fast and robust.

<!-- Added comprehensive architectural systems details for public engineering review -->

<!-- Refactored logging triggers for structured telemetry and observability endpoints -->

<!-- Tuned default asynchronous timeout configurations for downstream service calls -->

<!-- Refactored logging triggers for structured telemetry and observability endpoints -->

