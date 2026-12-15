#!/usr/bin/env bash
# Create or import the AgentMesh team code signing identity.
#
# The App is shipped signed with a self-signed certificate instead of a Developer ID. Every build
# then carries the same designated requirement, so macOS keeps Full Disk Access and other TCC
# grants across updates. Anyone who builds a release must use the same key material: if two
# people build with different certificates, macOS treats the update as a different app.
#
# Usage:
#   scripts/macos/signing-identity.sh create [identity]     # new owner identity
#   scripts/macos/signing-identity.sh import <id.p12>       # team member: shared identity
#   scripts/macos/signing-identity.sh show
#
# import asks for the p12 export password. When the keychain asks whether codesign may use the
# key, choose "Always Allow", otherwise every build prompts.
set -Eeuo pipefail

readonly DIR="${HOME}/.config/agentmesh/signing"
readonly KEYCHAIN="${AGENTMESH_SIGNING_KEYCHAIN:-${HOME}/Library/Keychains/login.keychain-db}"

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

die() {
  printf 'signing-identity: %s\n' "$1" >&2
  exit 1
}

require_macos() {
  [[ "$(uname -s)" == "Darwin" ]] || die "macOS only"
  command -v openssl >/dev/null || die "openssl is required"
  command -v security >/dev/null || die "security is required"
}

# write_identity_file <identity>: remembers the certificate name for the release script.
write_identity_file() {
  local identity="$1"
  mkdir -p "${DIR}"
  chmod 700 "${DIR}"
  printf '%s\n' "${identity}" >"${DIR}/identity"
  chmod 600 "${DIR}/identity"
}

# install_into_keychain <identity> <password>: import the p12, trust its certificate for code
# signing in the user trust domain, and confirm codesign accepts it.
install_into_keychain() {
  local identity="$1" password="$2"
  # -T lets codesign use the key without a prompt after the first "Always Allow".
  security import "${DIR}/id.p12" -k "${KEYCHAIN}" -P "${password}" -T /usr/bin/codesign
  security add-trusted-cert -p codeSign -r trustRoot -k "${KEYCHAIN}" "${DIR}/cert.pem"
  write_identity_file "${identity}"
  security find-identity -v -p codesigning "${KEYCHAIN}" | grep -F "\"${identity}\"" >/dev/null \
    || die "identity \"${identity}\" is not usable for code signing; trust the certificate for Code Signing in Keychain Access"
  printf 'signing-identity: "%s" is ready (%s)\n' "${identity}" "${DIR}"
}

cmd_create() {
  require_macos
  local identity="${1:-AgentMesh Team Signing}"
  local password
  [[ ! -e "${DIR}/id.p12" ]] || die "${DIR}/id.p12 already exists; run 'show' or move it away first"
  mkdir -p "${DIR}"
  chmod 700 "${DIR}"
  umask 077
  password="$(openssl rand -base64 24)"
  openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
    -keyout "${DIR}/key.pem" -out "${DIR}/cert.pem" \
    -subj "/CN=${identity}/O=AgentMesh" \
    -addext "basicConstraints=critical,CA:false" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=critical,codeSigning"
  printf '%s\n' "${password}" >"${DIR}/password.txt"
  chmod 600 "${DIR}/password.txt" "${DIR}/key.pem"
  openssl pkcs12 -export -inkey "${DIR}/key.pem" -in "${DIR}/cert.pem" -out "${DIR}/id.p12" \
    -name "${identity}" -passout "pass:${password}"
  chmod 600 "${DIR}/id.p12"
  install_into_keychain "${identity}" "${password}"
  printf 'Back up %s somewhere private: only this key signs updates macOS accepts.\n' "${DIR}" >&2
}

# cmd_import <id.p12>: install a team identity exported from another Mac.
cmd_import() {
  require_macos
  local source="${1:-}" identity="AgentMesh Team Signing" password="${AGENTMESH_P12_PASSWORD:-}"
  [[ -n "${source}" ]] || die "usage: signing-identity.sh import <id.p12>"
  [[ -f "${source}" ]] || die "missing ${source}"
  if [[ -z "${password}" ]]; then
    read -r -s -p "p12 password: " password
    printf '\n'
  fi
  mkdir -p "${DIR}"
  chmod 700 "${DIR}"
  cp -- "${source}" "${DIR}/id.p12"
  chmod 600 "${DIR}/id.p12"
  # Keep the certificate next to the key so it can be re-trusted or handed to a teammate.
  # Older exports use RC2, which OpenSSL 3 only reads with -legacy; LibreSSL needs no flag.
  openssl pkcs12 -in "${DIR}/id.p12" -passin "pass:${password}" -nokeys -clcerts -out "${DIR}/cert.pem" 2>/dev/null \
    || openssl pkcs12 -in "${DIR}/id.p12" -passin "pass:${password}" -legacy -nokeys -clcerts -out "${DIR}/cert.pem"
  chmod 600 "${DIR}/cert.pem"
  identity="$(openssl x509 -in "${DIR}/cert.pem" -noout -subject -nameopt multiline | sed -n 's/^ *commonName *= *//p')"
  [[ -n "${identity}" ]] || die "could not read the certificate name from ${DIR}/cert.pem"
  install_into_keychain "${identity}" "${password}"
}

cmd_show() {
  [[ -f "${DIR}/cert.pem" ]] || die "no identity in ${DIR}"
  security find-identity -v -p codesigning "${KEYCHAIN}"
  openssl x509 -in "${DIR}/cert.pem" -noout -subject -enddate
}

main() {
  case "${1:-}" in
    create) shift; cmd_create "$@" ;;
    import) shift; cmd_import "$@" ;;
    show) shift; cmd_show "$@" ;;
    -h|--help) usage 0 ;;
    *) usage 2 ;;
  esac
}

main "$@"
