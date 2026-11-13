.PHONY: install build build-local build-playground start stop restart status logs run test check docker-build docker-up docker-down clean

install:
	./service.sh install

build:
	./service.sh build

build-local:
	./service.sh build-rust

build-playground:
	./service.sh build-playground

start:
	./service.sh start

stop:
	./service.sh stop

restart:
	./service.sh restart

status:
	./service.sh status

logs:
	./service.sh logs

run:
	cargo run --locked --bin ctx-cache-compressor

test:
	cargo test --locked

check:
	./service.sh check

docker-build:
	docker build --tag ctx-cache-compressor:local .

docker-up:
	docker compose up --build --detach

docker-down:
	docker compose down

clean:
	cargo clean
