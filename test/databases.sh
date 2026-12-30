#!/bin/sh
# Starts the databases of the tests in Docker, only for this computer, and removes them again.
#
#   sh test/databases.sh start > /tmp/databases.env    then: set -a; . /tmp/databases.env; set +a; node --test
#   sh test/databases.sh stop
set -eu

NAME=conduit-db-test
PASSWORD=plugin-Test-7
CERTS="${TMPDIR:-/tmp}/$NAME-certs"

stop() {
  for kind in postgres mysql redis mongodb replica; do docker rm -fv "$NAME-$kind" >/dev/null 2>&1 || true; done
  rm -rf "$CERTS"
}

certificates() {
  mkdir -p "$CERTS"
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=Conduit test CA" -keyout "$CERTS/ca.key" -out "$CERTS/ca.crt" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout "$CERTS/server.key" -out "$CERTS/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth,clientAuth\n' >"$CERTS/server.ext"
  openssl x509 -req -in "$CERTS/server.csr" -CA "$CERTS/ca.crt" -CAkey "$CERTS/ca.key" -CAcreateserial -days 30 \
    -extfile "$CERTS/server.ext" -out "$CERTS/server.crt" 2>/dev/null
  cat "$CERTS/server.crt" "$CERTS/server.key" >"$CERTS/server.pem"
  openssl rand -base64 90 | tr -d '\n' >"$CERTS/replica.key"
  chmod 644 "$CERTS"/*
}

# The servers want a key that only they can read, so each gets a copy of its own.
run() {
  kind=$1 port=$2 owner=$3
  shift 3
  docker run -d --rm --name "$NAME-$kind" --memory 512m -p "127.0.0.1::$port" -v "$CERTS:/certs:ro" "$@" >/dev/null
}
own() { echo "mkdir -p /tls && cp /certs/* /tls && chown -R $1 /tls && chmod 700 /tls && chmod 600 /tls/* && exec docker-entrypoint.sh"; }
address() { docker port "$NAME-$1" "$2" | head -n 1 | sed 's/.*:/localhost:/'; }
until_ready() {
  i=0
  until "$@" >/dev/null 2>&1; do
    i=$((i + 1))
    [ $i -lt 90 ] || { echo "Not ready: $*" >&2; exit 1; }
    sleep 1
  done
}

start() {
  stop
  certificates
  run postgres 5432 postgres -e POSTGRES_PASSWORD=$PASSWORD --entrypoint sh postgres:17-alpine -c \
    "$(own postgres) postgres -c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tls/server.key -c fsync=off"
  run mysql 3306 mysql -e MYSQL_ROOT_PASSWORD=$PASSWORD --entrypoint sh mysql:8.4 -c \
    "$(own mysql) mysqld --ssl-ca=/tls/ca.crt --ssl-cert=/tls/server.crt --ssl-key=/tls/server.key \
     --secure-file-priv= --local-infile=ON --performance-schema=OFF --innodb-buffer-pool-size=64M --innodb-flush-log-at-trx-commit=0 --skip-log-bin"
  run redis 6379 redis -p 127.0.0.1::6380 --entrypoint sh redis:8-alpine -c \
    "$(own redis) redis-server --requirepass $PASSWORD --port 6379 --tls-port 6380 --tls-auth-clients no --save '' \
     --tls-cert-file /tls/server.crt --tls-key-file /tls/server.key --tls-ca-cert-file /tls/ca.crt"
  mongo="--tlsMode preferTLS --tlsCertificateKeyFile /tls/server.pem --tlsCAFile /tls/ca.crt --tlsAllowConnectionsWithoutCertificates --wiredTigerCacheSizeGB 0.25"
  run mongodb 27017 mongodb -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=$PASSWORD --entrypoint sh mongo:8.0 -c \
    "$(own mongodb) mongod $mongo"
  run replica 27017 mongodb -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=$PASSWORD --entrypoint sh mongo:8.0 -c \
    "$(own mongodb) mongod $mongo --replSet rs0 --keyFile /tls/replica.key"

  # Over the network, because the first start of these images has a server that listens only inside.
  until_ready docker exec $NAME-postgres pg_isready -h 127.0.0.1
  until_ready docker exec $NAME-mysql mysqladmin ping -h 127.0.0.1 -uroot "-p$PASSWORD"
  until_ready docker exec $NAME-redis redis-cli ping
  shell="mongosh --quiet mongodb://root:$PASSWORD@127.0.0.1:27017/admin --eval"
  until_ready docker exec $NAME-mongodb $shell 'db.runCommand({ ping: 1 })'
  until_ready docker exec $NAME-replica $shell 'try { rs.status() } catch { rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "localhost:27017" }] }) }; if (!db.hello().isWritablePrimary) quit(1)'

  cat <<EOF
TEST_POSTGRES=postgres://postgres:$PASSWORD@$(address postgres 5432)/postgres
TEST_POSTGRES_CA=$CERTS/ca.crt
TEST_MYSQL=mysql://root:$PASSWORD@$(address mysql 3306)
TEST_MYSQL_CA=$CERTS/ca.crt
TEST_REDIS=redis://:$PASSWORD@$(address redis 6379)
TEST_REDIS_TLS=redis://:$PASSWORD@$(address redis 6380)
TEST_REDIS_CA=$CERTS/ca.crt
TEST_MONGODB=mongodb://root:$PASSWORD@$(address mongodb 27017)
TEST_MONGODB_REPLICA=mongodb://root:$PASSWORD@$(address replica 27017)
TEST_MONGODB_CA=$CERTS/ca.crt
EOF
}

case "${1:-}" in
  start | stop) "$1" ;;
  *) echo "Usage: sh test/databases.sh start|stop" >&2; exit 2 ;;
esac
