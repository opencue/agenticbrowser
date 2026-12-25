#!/usr/bin/env bash
# GitHub cancels a job that got no machine within 15 minutes, which happens to the macOS jobs when it is short of Macs.
# Starts those jobs again. Needs GH_TOKEN and GITHUB_REPOSITORY; DRY_RUN=1 only prints.
#
# A run is left alone when a job really failed, when it is not the newest CI run of its branch (starting it again would
# cancel the newer one: they share a concurrency group), or when its pull request is closed or has moved on.
set -euo pipefail

repo=${GITHUB_REPOSITORY:?}
max_attempts=${MAX_ATTEMPTS:-30}
since=$(date -u -d "${MAX_AGE:-12 hours ago}" +%Y-%m-%dT%H:%M:%SZ)

runs=$(gh api "repos/$repo/actions/workflows/ci.yml/runs?per_page=100&created=>=$since" --jq '
  .workflow_runs | group_by([.event, .head_branch, .head_repository.id]) | map(max_by(.run_number)) | .[]
  | select(.status == "completed" and (.conclusion == "cancelled" or .conclusion == "failure"))
  | [.id, .run_attempt, .event, .head_sha] | @tsv')

while IFS=$'\t' read -r id attempt event sha; do
  [[ -n "$id" ]] || continue
  if (( attempt >= max_attempts )); then echo "$id: $attempt attempts, given up"; continue; fi
  if [[ "$event" == pull_request ]]; then
    open=$(gh api "repos/$repo/commits/$sha/pulls" --jq "[.[] | select(.state == \"open\" and .head.sha == \"$sha\")] | length")
    if [[ "$open" == 0 ]]; then echo "$id: its pull request is closed or has a newer commit"; continue; fi
  fi
  jobs=$(gh api "repos/$repo/actions/runs/$id/jobs?per_page=100" --jq '.jobs[] | [.id, .conclusion] | @tsv')
  if grep -qE $'\t(failure|timed_out)$' <<<"$jobs"; then echo "$id: a job really failed"; continue; fi
  cancelled=$(awk -F'\t' '$2 == "cancelled" { print $1 }' <<<"$jobs")
  no_machine=0
  for job in $cancelled; do
    if gh api "repos/$repo/check-runs/$job/annotations" --jq '.[].message' | grep -q 'was not acquired by Runner'; then
      no_machine=1
    else
      no_machine=0
      break # somebody cancelled it
    fi
  done
  if (( ! no_machine )); then echo "$id: not cancelled for want of a machine"; continue; fi
  echo "$id: no machine at attempt $attempt, starting again"
  [[ -n "${DRY_RUN:-}" ]] || gh run rerun "$id" --repo "$repo" --failed || echo "$id: could not be started again"
done <<<"$runs"
