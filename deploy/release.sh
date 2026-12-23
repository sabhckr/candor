#!/usr/bin/env bash
# Release one version to Kubernetes, and put the previous one back if it does not start.
#   deploy/release.sh OVERLAY TAG [CONTEXT]
#   deploy/release.sh local 1a2b3c4d5e6f colima-candor
# Database migrations are not undone (docs/DEPLOYMENT.md).
set -euo pipefail
cd "$(dirname "$0")/k8s/overlays/$1"
tag=$2
k=(kubectl -n "$(sed -n 's/^namespace: //p' kustomization.yaml)")
[ -z "${3:-}" ] || k+=(--context "$3")
timeout=${ROLLOUT_TIMEOUT:-300s}
apps=(api web)

# The exact revision running now. "rollout undo" alone means "one before the latest", which
# is an older release when the new one never got as far as a revision of its own.
before=()
for app in "${apps[@]}"; do
  before+=("$("${k[@]}" get deployment "$app" --ignore-not-found \
    -o jsonpath='{.metadata.annotations.deployment\.kubernetes\.io/revision}')")
done

kubectl kustomize . | sed -E "s#(image: .*candor-(api|web)):.*#\1:$tag#" | "${k[@]}" apply -f -

ok=yes
for app in "${apps[@]}"; do
  "${k[@]}" rollout status "deployment/$app" --timeout="$timeout" || { ok=no; break; }
done
if [ $ok = yes ]; then
  # Through the website to the API and its database.
  "${k[@]}" exec deployment/web -- node -e \
    'fetch("http://web/api/health").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' || ok=no
fi
if [ $ok = yes ]; then echo "Released $tag."; exit 0; fi

"${k[@]}" get pods
echo "Version $tag did not start. Putting the previous version back."
for i in "${!apps[@]}"; do
  [ -n "${before[$i]}" ] || continue
  "${k[@]}" rollout undo "deployment/${apps[$i]}" --to-revision="${before[$i]}"
  "${k[@]}" rollout status "deployment/${apps[$i]}" --timeout="$timeout"
done
exit 1
