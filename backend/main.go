package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"tinycloud/gateway"
	"tinycloud/mockservice"
	"tinycloud/threat"
	"tinycloud/ws"

	"github.com/redis/go-redis/v9"
)

func main() {
	log.Println("Starting TinyCloud Edge Gateway Engine...")

	// 1. Load Configurations from Environment Variables
	redisAddr := os.Getenv("REDIS_ADDR")
	if redisAddr == "" {
		redisAddr = "localhost:6379"
	}
	kafkaBrokersStr := os.Getenv("KAFKA_BROKERS")
	if kafkaBrokersStr == "" {
		kafkaBrokersStr = "localhost:9094"
	}
	kafkaBrokers := strings.Split(kafkaBrokersStr, ",")

	mockServiceURL := os.Getenv("MOCK_SERVICE_URL")
	if mockServiceURL == "" {
		mockServiceURL = "http://localhost:8082"
	}

	log.Printf("Configured Redis Addr: %s", redisAddr)
	log.Printf("Configured Kafka Brokers: %v", kafkaBrokers)
	log.Printf("Configured Mock Downstream Service: %s", mockServiceURL)

	// 2. Initialize Redis Client
	rClient := redis.NewClient(&redis.Options{
		Addr:         redisAddr,
		DialTimeout:  5 * time.Second,
		ReadTimeout:  3 * time.Second,
		WriteTimeout: 3 * time.Second,
		PoolSize:     50, // high-concurrency pool
	})

	// Test Redis Connection
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := rClient.Ping(ctx).Result()
	if err != nil {
		log.Fatalf("Critical: Failed to connect to Redis: %v", err)
	}
	log.Println("Successfully connected to Redis.")

	// Flush old stats metrics for clean demo on boot
	rClient.Del(ctx, "metrics:total_requests", "metrics:blocked_requests", "metrics:error_requests", "metrics:successful_requests", "metrics:total_threats_blocked")

	// 3. Initialize Kafka Log Producer
	logTopic := "gateway-logs"
	kafkaProd := gateway.NewProducer(kafkaBrokers, logTopic)
	log.Printf("Kafka Producer initialized for topic '%s'.", logTopic)

	// 4. Initialize Rate Limiter (Token Bucket)
	// Default config: Capacity=20 tokens, RefillRate=5 tokens/sec
	limiter := gateway.NewLimiter(rClient, 20, 5)
	log.Println("Redis Rate Limiter (Token Bucket) initialized (Cap=20, Refill=5/s).")

	// 5. Initialize Ingress Gateway Proxy Handler
	proxy, err := gateway.NewProxy(mockServiceURL, limiter, rClient, kafkaProd)
	if err != nil {
		log.Fatalf("Failed to initialize proxy: %v", err)
	}

	// 6. Start Mock Microservice on Port 8082
	go mockservice.Start("8082")

	// 7. Start Threat Detector Kafka Consumer
	detector := threat.NewDetector(kafkaBrokers, logTopic, rClient)
	go detector.Start()

	// 8. Start WebSocket Hub & Server
	hub := ws.NewHub(rClient)
	go hub.Run()

	wsMux := http.NewServeMux()
	wsMux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		ws.ServeWs(hub, w, r)
	})

	wsServer := &http.Server{
		Addr:    ":8081",
		Handler: wsMux,
	}
	go func() {
		log.Println("Starting WebSocket Telemetry Server on port 8081...")
		if err := wsServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("WebSocket server failed: %v", err)
		}
	}()

	// 9. Start Primary Gateway Ingress HTTP Proxy Server on Port 8080
	gwServer := &http.Server{
		Addr:    ":8080",
		Handler: proxy,
	}
	go func() {
		log.Println("Starting Ingress Gateway Proxy on port 8080...")
		if err := gwServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("Gateway Proxy failed: %v", err)
		}
	}()

	// 10. Handle Graceful Shutdown
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop

	log.Println("Shutting down TinyCloud Gateway gracefully...")

	// Create shutdown contexts
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()

	// Shutdown servers
	_ = gwServer.Shutdown(shutdownCtx)
	_ = wsServer.Shutdown(shutdownCtx)

	// Close Kafka resources
	kafkaProd.Close()
	detector.Close()

	// Close Redis
	_ = rClient.Close()

	log.Println("TinyCloud services shutdown completed.")
}
