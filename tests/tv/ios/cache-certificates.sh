#!/usr/bin/env bash
set -euo pipefail
device=$1
cd "$2"
umask 077
cat > ca.cnf <<'EOF'
[req]
prompt = no
distinguished_name = issuer
x509_extensions = extensions
[issuer]
CN = Television fixture issuer
[extensions]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
EOF
cat > server.cnf <<'EOF'
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1,DNS:localhost,DNS:tv-proxy.invalid
EOF
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -sha256 -config ca.cnf -keyout ca.key -out ca.crt
openssl req -new -newkey rsa:2048 -nodes -sha256 -subj '/CN=localhost' -keyout server.key -out server.csr
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -sha256 -extfile server.cnf -out server.crt
openssl x509 -in ca.crt -outform DER -out ca.cer
# The issuer is unique to this run and only trusted by the disposable test simulator.
xcrun simctl keychain "$device" add-root-cert ca.cer
