package mockservice

import (
	"encoding/json"
	"log"
	"math/rand"
	"net/http"
	"time"
)

type User struct {
	ID    int    `json:"id"`
	Name  string `json:"name"`
	Email string `json:"email"`
}

type Product struct {
	ID    int     `json:"id"`
	Name  string  `json:"name"`
	Price float64 `json:"price"`
}

func Start(port string) {
	mux := http.NewServeMux()

	mux.HandleFunc("/api/users", func(w http.ResponseWriter, r *http.Request) {
		// Simulate dynamic downstream latency
		time.Sleep(time.Duration(10+rand.Intn(40)) * time.Millisecond)

		users := []User{
			{ID: 1, Name: "John Doe", Email: "john@example.com"},
			{ID: 2, Name: "Jane Smith", Email: "jane@example.com"},
			{ID: 3, Name: "Alice Johnson", Email: "alice@example.com"},
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(users)
	})

	mux.HandleFunc("/api/products", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(time.Duration(5+rand.Intn(20)) * time.Millisecond)

		products := []Product{
			{ID: 101, Name: "Cloud Proxy Pro", Price: 49.99},
			{ID: 102, Name: "WAF Premium Shield", Price: 199.99},
			{ID: 103, Name: "Rate Limiter Core", Price: 9.99},
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(products)
	})

	mux.HandleFunc("/api/payments", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(time.Duration(50+rand.Intn(100)) * time.Millisecond)

		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		response := map[string]interface{}{
			"status":         "success",
			"transaction_id": "tx_mock_123456789",
			"amount":         99.99,
			"processed_at":   time.Now().Format(time.RFC3339),
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(response)
	})

	// Login endpoint to test credential stuffing detection
	mux.HandleFunc("/api/login", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(time.Duration(15+rand.Intn(30)) * time.Millisecond)

		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var credentials struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}

		if err := json.NewDecoder(r.Body).Decode(&credentials); err != nil {
			http.Error(w, "Bad request", http.StatusBadRequest)
			return
		}

		// Simple mock logic: admin/admin is success, anything else fails
		if credentials.Username == "admin" && credentials.Password == "admin" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]string{"token": "mock_jwt_token_admin"})
		} else {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			json.NewEncoder(w).Encode(map[string]string{"error": "Invalid credentials"})
		}
	})

	log.Printf("Starting Downstream Mock Microservice on port %s...", port)
	if err := http.ListenAndServe(":"+port, mux); err != nil {
		log.Fatalf("Mock service failed: %v", err)
	}
}
