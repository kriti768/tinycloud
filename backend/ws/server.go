package ws

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

type Hub struct {
	redisClient *redis.Client
	clients     map[*Client]bool
	register    chan *Client
	unregister  chan *Client
	broadcast   chan []byte
	mutex       sync.RWMutex
}

type Client struct {
	hub  *Hub
	conn *websocket.Conn
	send chan []byte
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 1024,
	CheckOrigin: func(r *http.Request) bool {
		// Allow connection from any origin for ease of demo (React dev server on port 5173)
		return true
	},
}

func NewHub(rClient *redis.Client) *Hub {
	return &Hub{
		redisClient: rClient,
		clients:     make(map[*Client]bool),
		register:    make(chan *Client),
		unregister:  make(chan *Client),
		broadcast:   make(chan []byte),
	}
}

func (h *Hub) Run() {
	// Central pub/sub reader: Listens to Redis channels and pipes them to the broadcast channel
	go h.listenRedisPubSub()

	for {
		select {
		case client := <-h.register:
			h.mutex.Lock()
			h.clients[client] = true
			h.mutex.Unlock()
			log.Printf("New WebSocket client connected. Active connections: %d", len(h.clients))
			
			// Send initial metrics dump on connect synchronously to avoid closed channel race condition
			h.sendInitialStats(client)

		case client := <-h.unregister:
			h.mutex.Lock()
			if _, ok := h.clients[client]; ok {
				delete(h.clients, client)
				close(client.send)
			}
			h.mutex.Unlock()
			log.Printf("WebSocket client disconnected. Active connections: %d", len(h.clients))

		case message := <-h.broadcast:
			h.mutex.RLock()
			for client := range h.clients {
				select {
				case client.send <- message:
				default:
					// If a client's write buffer is full, remove it to avoid blocking others
					go func(c *Client) { h.unregister <- c }(client)
				}
			}
			h.mutex.RUnlock()
		}
	}
}

func (h *Hub) listenRedisPubSub() {
	ctx := context.Background()
	pubsub := h.redisClient.Subscribe(ctx, "telemetry:feed", "telemetry:alerts")
	defer pubsub.Close()

	ch := pubsub.Channel()
	for msg := range ch {
		// Wrap message in a standard format showing channel name
		// Format: {"type": "feed"|"alert", "data": ...}
		var msgType string
		if msg.Channel == "telemetry:feed" {
			msgType = "feed"
		} else {
			msgType = "alert"
		}

		wrapped := []byte(`{"type":"` + msgType + `","data":` + msg.Payload + `}`)
		h.broadcast <- wrapped
	}
}

func (h *Hub) sendInitialStats(client *Client) {
	ctx := context.Background()
	
	// Fetch current metrics from Redis
	totalReqs, _ := h.redisClient.Get(ctx, "metrics:total_requests").Int64()
	blockedReqs, _ := h.redisClient.Get(ctx, "metrics:blocked_requests").Int64()
	errorReqs, _ := h.redisClient.Get(ctx, "metrics:error_requests").Int64()
	successReqs, _ := h.redisClient.Get(ctx, "metrics:successful_requests").Int64()
	totalThreats, _ := h.redisClient.Get(ctx, "metrics:total_threats_blocked").Int64()

	geoDist, _ := h.redisClient.ZRangeWithScores(ctx, "metrics:geo_distribution", 0, -1).Result()
	geoJSON := "{"
	for i, z := range geoDist {
		geoJSON += `"` + z.Member.(string) + `":` + strconv.FormatFloat(z.Score, 'f', -1, 64)
		if i < len(geoDist)-1 {
			geoJSON += ","
		}
	}
	geoJSON += "}"

	// Fetch recent alerts history from Redis
	alertsList, _ := h.redisClient.LRange(ctx, "metrics:alerts_history", 0, -1).Result()
	alertsJSON := "["
	for i, alert := range alertsList {
		alertsJSON += alert
		if i < len(alertsList)-1 {
			alertsJSON += ","
		}
	}
	alertsJSON += "]"

	// Assemble the initial stats response
	statsJSON := []byte(
		fmt.Sprintf(
			`{"type":"init_stats","data":{"total_requests":%d,"blocked_requests":%d,"error_requests":%d,"success_requests":%d,"total_threats":%d,"geo_distribution":%s,"alerts_history":%s}}`,
			totalReqs, blockedReqs, errorReqs, successReqs, totalThreats, geoJSON, alertsJSON,
		),
	)

	select {
	case client.send <- statsJSON:
	default:
		// Client closed early
	}
}

func (c *Client) writePump() {
	ticker := time.NewTicker(30 * time.Second)
	defer func() {
		ticker.Stop()
		c.conn.Close()
	}()

	for {
		select {
		case message, ok := <-c.send:
			c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if !ok {
				c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}

			w, err := c.conn.NextWriter(websocket.TextMessage)
			if err != nil {
				return
			}
			w.Write(message)

			// Add queued chat messages to the current websocket message.
			n := len(c.send)
			for i := 0; i < n; i++ {
				w.Write([]byte{'\n'})
				w.Write(<-c.send)
			}

			if err := w.Close(); err != nil {
				return
			}

		case <-ticker.C:
			c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

func (c *Client) readPump() {
	defer func() {
		c.hub.unregister <- c
		c.conn.Close()
	}()

	c.conn.SetReadLimit(512)
	c.conn.SetReadDeadline(time.Now().Add(60 * time.Second))
	c.conn.SetPongHandler(func(string) error {
		c.conn.SetReadDeadline(time.Now().Add(60 * time.Second))
		return nil
	})

	for {
		_, _, err := c.conn.ReadMessage()
		if err != nil {
			break
		}
		// We discard client-to-server messages in this read loop
		// since we only push data down to clients.
	}
}

func ServeWs(hub *Hub, w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[Error] Failed to upgrade WebSocket connection: %v", err)
		return
	}

	client := &Client{
		hub:  hub,
		conn: conn,
		send: make(chan []byte, 2048),
	}

	hub.register <- client

	// Start read/write pumps in dedicated goroutines
	go client.writePump()
	go client.readPump()
}
