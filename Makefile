.PHONY: install build build-local build-playground start stop restart status logs run test check bench docker-build docker-up docker-down
install build start stop restart status logs check bench:
	./service.sh $@
build-local:
	./service.sh build-go
build-playground:
	./service.sh build-playground
run:
	go run ./cmd/ctx-cache-compressor
test:
	go test -race ./...
docker-build:
	docker build --tag ctx-cache-compressor:local .
docker-up:
	docker compose up --build --detach
docker-down:
	docker compose down
