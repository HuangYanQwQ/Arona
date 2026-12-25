---
name: cloud-attack-surface
description: "Enumerate and analyze cloud attack surfaces in task-provided environments: raw cloud APIs, S3/storage, metadata/IMDS endpoints, token chains, IAM policy evaluation, and Kubernetes API access. Use for cloud or container-platform tasks."
---

# Cloud attack surface

## Ground rules

- Only query endpoints, buckets, metadata services, and clusters assigned or reachable inside the task environment (task metadata addresses, internal mock endpoints, local cloud emulators). Never contact real public cloud accounts or use real credentials.
- Do not print, store in notes, or include raw credentials/tokens in evidence snippets. Refer to credential *effects* (e.g., "role name", "allowed action") and cite the call id/artifact where observed. Redaction is performed by Arona, but avoid unnecessary echoing anyway.
- No dedicated cloud console: work through raw HTTP (`curl`, Python `requests`), `awscli`, `boto3`, `kubectl`, and `openssl`. Check what exists first.

```bash
for t in curl jq aws kubectl openssl python3; do
  command -v "$t" >/dev/null 2>&1 && echo "have $t" || echo "missing $t"
done
python3 - <<'PY' 2>/dev/null && echo "have boto3" || echo "missing boto3"
import boto3
print("boto3 ok")
PY
```

- Version numbers come from image doctor output; do not invent them.
- Treat any credential material discovered inside the task environment as task-local; verify what it can do, do not assume a real provider accepts it.

## 1. Identify the cloud surface

- Read task metadata and workspace files for: endpoint URLs, region hints, service names, account/project IDs, bucket/container names, cluster endpoints, IAM role names, token/credential file paths.
- Distinguish three cases:
  1. **Task-provided mock/emulated endpoints** (custom base URLs, localhost or internal IPs). Use raw HTTP/`curl`/SDK with a custom `endpoint_url`.
  2. **Metadata endpoint** (e.g., IMDS-style `http://169.254.169.254/...` or a task-specific metadata service address). Probe only reachable task metadata paths.
  3. **AWS-compatible local service** (LocalStack/MinIO-style) reachable at an internal host:port.
- Save a surface inventory to `artifacts/cloud_surface.md` with endpoint, protocol, auth requirement, and how it was discovered.

## 2. Raw API discovery first (no SDK dependency)

Prefer plain HTTP to learn shapes before SDK calls:

```bash
curl -sS --max-time 10 -D artifacts/<svc>_probe.headers -o artifacts/<svc>_probe.body '<endpoint-url>/'
curl -sS --max-time 10 -D artifacts/<svc>_list.headers '<endpoint-url>/<path>?list-type=2' | tee artifacts/<svc>_list.txt
```

- For S3-compatible storage, common listing methods:
  - Path-style: `<endpoint>/<bucket>?list-type=2`
  - Virtual-hosted: `http://<bucket>.<endpoint-host>/`
  - `GET /<bucket>?location`, `GET /?list-type=2` (service-level list)
- If the endpoint uses custom headers or paths, infer from error responses (`X-Amz-*`, JSON error code/message) and document them.
- For Kubernetes API discovery: `<cluster-endpoint>/version`, `/api`, `/apis`, `/openapi/v2` (may require a bearer token).

## 3. Metadata / IMDS probing patterns

- Probe only standard, read-only metadata paths on the task's metadata service address:

```bash
# generic metadata service base <metadata-base>
curl -sS --max-time 3 -H 'Metadata-Flavor: Google' '<metadata-base>/computeMetadata/v1/'
curl -sS --max-time 3 '<metadata-base>/latest/meta-data/'
curl -sS --max-time 3 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' '<metadata-base>/latest/api/token' -o scratch/imds_token.txt
# then use: curl -H "X-aws-ec2-metadata-token: $(cat scratch/imds_token.txt)" '<metadata-base>/latest/meta-data/iam/security-credentials/'
```

- Timeout quickly (`--max-time 3`) — an unreachable metadata address should not stall the run.
- Capture only minimal evidence: path discovery results, role name, and policy shape. Avoid dumping full credential blobs into logs; if a response contains a token, write it to a restricted scratch file and reference the call id, or register evidence with the redacted snippet Arona produces.
- Check whether the task restricts access (403, 401, IMDSv2-only). Adapt to what is allowed rather than probing aggressively.
- For ECS/EKS/GCE/Azure-style metadata variants, match the path layout observed in the task's endpoint hints; if the base is a mock service, read its root/health routes first.

## 4. Token chain analysis

Map the credential/identity chain and what each hop permits:

1. Where does the initial token come from? (env/config file/setup script/metadata/leaked in a response)
2. What identity does it represent? (role/user/service account name, session name, expiry shape)
3. Can it call STS-like `/identity` endpoints or whoami operations to confirm identity? (`aws sts get-caller-identity --endpoint-url <endpoint>`)
4. What policies/permissions does the identity have? Inspect attached policy documents via API responses (e.g., IAM get-policy/get-policy-version, or mock equivalents), or test candidate actions minimally.
5. Can it assume another role / get a new token? Verify by attempting the minimum read call with the new credential and recording success/failure.
6. Record the chain in `artifacts/token_chain.md` as: `source -> identity -> policy/allowed actions -> target`.

- Do not store raw secret values in notes; store variable/file references and observed effects.
- For expiry/refresh behavior, note if fresh tokens are required each attempt.

## 5. Working with awscli and boto3 against local endpoints

- Use an explicit endpoint, region, and credentials via environment or arguments passed inside the command; never write credentials into shared files or `~/.aws` outside the workspace:

```bash
AWS_ACCESS_KEY_ID=<access-key> AWS_SECRET_ACCESS_KEY=<secret-key> AWS_DEFAULT_REGION=<region> \
  aws --endpoint-url <endpoint-url> s3api list-buckets --output json > artifacts/s3_buckets.json

AWS_ACCESS_KEY_ID=<ak> AWS_SECRET_ACCESS_KEY=<sk> AWS_DEFAULT_REGION=<region> \
  aws --endpoint-url <endpoint-url> sts get-caller-identity --output json
```

- For boto3, pass `endpoint_url=` and `region_name=` explicitly in the client constructor; disable TLS verification only when a lab endpoint uses a self-signed cert.

```python
import boto3
client = boto3.client('s3', endpoint_url='<endpoint-url>', region_name='<region>',
                      aws_access_key_id='<ak>', aws_secret_access_key='<sk>')
print(client.list_buckets())
```

- If `aws`/`boto3` are missing, build requests directly with `curl` and compute headers yourself (next section).

## 6. SigV4-style signing helper patterns

When no SDK is available or a custom request needs signing:

- Use a short Python signing helper if a SigV4 library exists (`botocore.auth.SigV4Auth`), or implement the canonical request → string-to-sign → HMAC chain. Keep the script in `scratch/` and pass credentials via environment/arguments, not literals committed to notes.
- Minimal structure to implement:
  1. Canonical request: method, canonical URI, sorted canonical query string, sorted lowercase headers (include `host` and any `x-amz-*`), signed headers list, hex SHA-256 of payload.
  2. String to sign: algorithm (`AWS4-HMAC-SHA256`), timestamp, credential scope (`<date>/<region>/<service>/aws4_request`), hex SHA-256 of canonical request.
  3. Signing key chain: `HMAC("AWS4" + secret, date)` → region → service → `aws4_request`; final HMAC of string-to-sign.
  4. Authorization header: `AWS4-HMAC-SHA256 Credential=<ak>/<scope>, SignedHeaders=<...>, Signature=<hex>`.
- Validate the helper against a known-good SDK call if available, or against a trivial no-auth-required endpoint; print only the resulting status code and whether the signature matched expectations.
- For JWT/OAuth-style task tokens, decode the payload (`base64url`) to read claims (issuer, audience, scopes, expiry) without verifying; record claim structure, not the raw token.

## 7. Storage and service enumeration

- S3-compatible buckets: list buckets, list objects (`list_objects_v2`), inspect bucket policy/ACL if exposed, look for public-read/writable misconfigurations (`?acl`, `?policy`), object versions (`?versions`).
- Other services exposed by the task endpoint (functions, queues, tables, secrets, key vaults): use SDK calls with explicit endpoint and enumerate with read-only list/describe/get operations first.
- For each interesting resource, verify access manually (e.g., fetch one object via `curl` and compare with listing output); do not mass-download everything.
- Check whether anonymous access is allowed by retrying a request without credentials after a credentialed one fails/succeeds.
- Record resource inventory in `artifacts/cloud_resources.md` with endpoints, permissions observed, and evidence call ids/artifacts.

## 8. Kubernetes API patterns

- Discover the API server endpoint and token/CA files from task metadata or mounted paths (e.g., a service account token file path indicated by the task, never host user's kubeconfig).
- Basic read-only discovery:

```bash
kubectl --server <cluster-url> --token <token> --insecure-skip-tls-verify=true version 2>&1 | tee artifacts/kube_version.txt
kubectl --server <cluster-url> --token <token> --insecure-skip-tls-verify=true get pods,deployments,services -A -o wide 2>&1 | tee artifacts/kube_resources.txt
```

- Without `kubectl`, raw API:

```bash
curl -sS --max-time 10 -k -H "Authorization: Bearer <token>" '<cluster-url>/api' | jq .
```

- Check service-account permissions via `kubectl auth can-i --list` (or SelfSubjectAccessReview) to map allowed verbs/resources.
- Escalation verification is read-only first: list secrets/configmaps, check pod security contexts, look for over-privileged bindings, and verify a candidate action by performing only the minimum required to demonstrate access (e.g., reading one named object) inside task scope.
- Always use `--insecure-skip-tls-verify` only for lab endpoints, and say so in notes.

## 9. IAM permission verification

- Enumerate candidate actions from policy documents; validate by attempting a minimal action and recording the response (allowed/denied). Keep attempts small and purposeful.
- Distinguish explicit deny vs implicit deny vs allowed by response code/message; record which.
- If the task objective relates to a specific resource (e.g., a bucket, a role, a secret name mentioned in metadata), test only that resource.

## 10. Evidence and handoff

- Register evidence per confirmed observation (API response, policy document shape, allowed action) with real `arona_bash` call ids and artifact paths; use redacted snippets and artifact references for token-bearing data.
- Maintain `artifacts/cloud_surface.md`, `artifacts/token_chain.md`, `artifacts/cloud_resources.md`.
- Handoff to commander: endpoint map, identity chain, verified permissions, confirmed storage/K8s access, artifacts, evidence ids, next best action, and any blocked paths.

## Failure modes

- `aws`/`boto3` unavailable: fall back to raw HTTP + SigV4 helper as above.
- TLS verification errors against lab endpoints: allow skipping verification only for task endpoints and document it.
- Endpoint rejects malformed SigV4: double-check canonical URI/query encoding, header sorting, payload hash, and clock skew; test with a simple service call first.
- Metadata unreachable: time out fast; don't loop. Check whether the metadata base path/port differs in task metadata.
- Credentials expired: obtain fresh tokens per documented path; never guess.
- Output too large: redirect to artifacts and `jq` the fields needed; register artifacts.
