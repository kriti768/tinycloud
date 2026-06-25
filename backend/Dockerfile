# --- Stage 1: Build the Go Binaries ---
FROM golang:1.20-alpine AS builder

WORKDIR /app

# Copy go.mod
COPY go.mod ./

# Copy the source code
COPY . .

# Tidy the modules to resolve dependencies and generate go.sum automatically
RUN go mod tidy

# Compile the binary with CGO disabled (pure Go) for alpine compatibility
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o tinycloud-bin main.go

# --- Stage 2: Final Light Running Environment ---
FROM alpine:3.18

RUN apk --no-cache add ca-certificates curl

WORKDIR /root/

# Copy the compiled binary from the builder stage
COPY --from=builder /app/tinycloud-bin .

# Expose ports:
# 8080 - Gateway proxy
# 8081 - WebSockets
# 8082 - Mock services
EXPOSE 8080 8081 8082

# Start the services
CMD ["./tinycloud-bin"]
