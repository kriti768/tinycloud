package gateway

import (
	"context"
	"encoding/json"
	"log"
	"time"

	"github.com/segmentio/kafka-go"
)

type LogEvent struct {
	Timestamp time.Time `json:"timestamp"`
	IP        string    `json:"ip"`
	Method    string    `json:"method"`
	Path      string    `json:"path"`
	UserAgent string    `json:"user_agent"`
	Payload   string    `json:"payload"`
	Status    int       `json:"status"`
	LatencyMs int64     `json:"latency_ms"`
	Country   string    `json:"country"` // Simulated geo location
	Blocked   bool      `json:"blocked"`
	Reason    string    `json:"reason"`
}

type Producer struct {
	writer  *kafka.Writer
	logChan chan LogEvent
	close   chan struct{}
}

func NewProducer(brokers []string, topic string) *Producer {
	writer := &kafka.Writer{
		Addr:     kafka.TCP(brokers...),
		Topic:    topic,
		Balancer: &kafka.LeastBytes{},
		// Set write timeout so gateway doesn't hang if Kafka is struggling
		WriteTimeout: 3 * time.Second,
		// Compress messages for network efficiency
		Compression: kafka.Snappy,
	}

	p := &Producer{
		writer:  writer,
		logChan: make(chan LogEvent, 10000), // Buffer up to 10k messages
		close:   make(chan struct{}),
	}

	// Start the log shipping worker pool
	go p.workerLoop()

	return p
}

// QueueLog sends the log event to the internal channel buffer.
// If the buffer is full, it drops the event to prevent slowing down the Gateway.
func (p *Producer) QueueLog(event LogEvent) {
	select {
	case p.logChan <- event:
		// Message successfully queued
	default:
		// Queue is full, discard telemetry to protect primary request performance
		log.Println("[Warning] Telemetry queue full, dropping request log event")
	}
}

func (p *Producer) workerLoop() {
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()

	var batch []kafka.Message
	const maxBatchSize = 100

	flush := func() {
		if len(batch) == 0 {
			return
		}
		err := p.writer.WriteMessages(context.Background(), batch...)
		if err != nil {
			log.Printf("[Error] Failed to write batch of %d logs to Kafka: %v", len(batch), err)
		} else {
			// Debug log commented out to prevent flooding
			// log.Printf("Successfully flushed %d logs to Kafka", len(batch))
		}
		batch = batch[:0]
	}

	for {
		select {
		case event := <-p.logChan:
			bytes, err := json.Marshal(event)
			if err != nil {
				log.Printf("[Error] Failed to marshal log event: %v", err)
				continue
			}

			batch = append(batch, kafka.Message{
				Key:   []byte(event.IP), // partition by IP to ensure order of logs per client IP
				Value: bytes,
			})

			if len(batch) >= maxBatchSize {
				flush()
			}

		case <-ticker.C:
			// Flush buffer periodically even if not full
			flush()

		case <-p.close:
			flush()
			return
		}
	}
}

func (p *Producer) Close() {
	close(p.close)
	if err := p.writer.Close(); err != nil {
		log.Printf("[Error] Error closing Kafka writer: %v", err)
	}
}
