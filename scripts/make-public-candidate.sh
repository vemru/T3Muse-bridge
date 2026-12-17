#!/usr/bin/env bash
# Build and verify a private, local-only candidate from an exact commit.
set -Eeuo pipefail
umask 077

public_name='T3Muse-bridge'

usage() {
  echo "Usage: $0 [--author-name NAME] [--author-email EMAIL] [--output-dir DIR] <full-commit-sha>" >&2
  echo '  --author-name/--author-email: paired explicit identity; required together and for --output-dir; email must be a GitHub noreply address.' >&2
  echo '  --output-dir DIR: preserve the verified candidate at exact new absolute DIR (outside this repo, no symlink components).' >&2
  echo '  Without identity flags and --output-dir: neutral rehearsal identity and the candidate is removed. Nothing is ever published.' >&2
  exit 2
}

author_name=''
author_email=''
author_name_supplied=0
author_email_supplied=0
output_dir=''
commit_sha=''

while [[ $# -gt 0 ]]; do
  case $1 in
    --author-name)
      [[ $# -ge 2 ]] || usage
      author_name=$2
      author_name_supplied=1
      shift 2
      ;;
    --author-name=*)
      author_name=${1#*=}
      author_name_supplied=1
      shift
      ;;
    --author-email)
      [[ $# -ge 2 ]] || usage
      author_email=$2
      author_email_supplied=1
      shift 2
      ;;
    --author-email=*)
      author_email=${1#*=}
      author_email_supplied=1
      shift
      ;;
    --output-dir)
      [[ $# -ge 2 ]] || usage
      output_dir=$2
      shift 2
      ;;
    --output-dir=*)
      output_dir=${1#*=}
      shift
      ;;
    --)
      shift
      [[ $# -eq 1 && -z $commit_sha ]] || usage
      commit_sha=$1
      shift
      ;;
    -*)
      usage
      ;;
    *)
      [[ -z $commit_sha ]] || usage
      commit_sha=$1
      shift
      ;;
  esac
done
[[ $commit_sha =~ ^[0-9a-fA-F]{40}$ ]] || usage

repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || {
  echo 'make-public-candidate: run inside the source Git repository' >&2
  exit 2
}
repo_root=$(realpath "$repo_root")
cd "$repo_root"
git cat-file -e "${commit_sha}^{commit}" 2>/dev/null || {
  echo 'make-public-candidate: commit does not exist in this repository' >&2
  exit 2
}

words_file=${PRIVATE_WORDS_FILE:-${HOME:?HOME must be set}/.config/muse-laptop-bridge/private-words.txt}
if [[ ! -f $words_file || ! -s $words_file || -L $words_file ]]; then
  echo 'make-public-candidate: private word list must exist and be non-empty' >&2
  exit 2
fi
words_file=$(realpath "$words_file")
[[ "$words_file" != "$repo_root/"* && $(stat -c %a "$words_file") == 600 && -O $words_file ]] || {
  echo 'make-public-candidate: require an owner-only external list (0600)' >&2
  exit 2
}

# A retained candidate requires an explicit paired identity, which is
# validated and never printed. A no-arguments rehearsal (no identity flags
# and no --output-dir) uses the neutral placeholder defaults restored below.
if [[ $author_name_supplied -ne $author_email_supplied ]]; then
  echo 'make-public-candidate: --author-name and --author-email must be passed together' >&2
  exit 2
fi
if [[ -n $output_dir && $author_name_supplied -eq 0 ]]; then
  echo 'make-public-candidate: a retained candidate requires --author-name and --author-email (values redacted)' >&2
  exit 2
fi
valid_author_name() {
  [[ -n $1 && ${#1} -le 100 && $1 != *[[:cntrl:]]* ]]
}
valid_noreply_email() {
  [[ $1 =~ ^[A-Za-z0-9._%+-]+@users\.noreply\.github\.com$ && ${#1} -le 254 ]]
}
if [[ $author_name_supplied -eq 1 ]]; then
  if ! valid_author_name "$author_name" || ! valid_noreply_email "$author_email"; then
    echo 'make-public-candidate: pass --author-name and a GitHub noreply --author-email (values redacted)' >&2
    exit 2
  fi
  candidate_identity='supplied'
else
  author_name='Public Candidate Builder'
  author_email='public-candidate@users.noreply.github.com'
  candidate_identity='neutral'
fi
unset author_name_supplied author_email_supplied

# Optional preserved output: --output-dir is the exact destination path
# itself. It must be a new canonical absolute path outside the source
# repository, with no symlink components and an existing owner parent.
# realpath -m must not change it, which also rejects symlink, dot, dot-dot,
# duplicate-slash and trailing-slash spellings.
output_dir_abs=''
if [[ -n $output_dir ]]; then
  [[ $output_dir == /* && $output_dir != '/' ]] || {
    echo 'make-public-candidate: --output-dir must be an absolute path other than /' >&2
    exit 2
  }
  output_dir_abs=$(realpath -m -- "$output_dir")
  [[ $output_dir_abs == "$output_dir" ]] || {
    echo 'make-public-candidate: --output-dir must be canonical (realpath -m must not change it)' >&2
    exit 2
  }
  case "$output_dir_abs" in
    "$repo_root"|"$repo_root"/*)
      echo 'make-public-candidate: --output-dir must be outside the source repository' >&2
      exit 2
      ;;
  esac
  check_path=$output_dir_abs
  while [[ $check_path != '/' ]]; do
    if [[ -L $check_path ]]; then
      echo 'make-public-candidate: --output-dir must not contain a symlink component' >&2
      exit 2
    fi
    check_path=$(dirname -- "$check_path")
  done
  if [[ -e $output_dir_abs || -L $output_dir_abs ]]; then
    echo 'make-public-candidate: --output-dir must be a new path that does not exist' >&2
    exit 2
  fi
  output_parent=$(dirname -- "$output_dir_abs")
  if [[ ! -d $output_parent || -L $output_parent || ! -O $output_parent ]]; then
    echo 'make-public-candidate: --output-dir parent must be an existing owner directory' >&2
    exit 2
  fi
  unset check_path output_parent
fi

tmp_root=$(mktemp -d /tmp/muse-public-candidate.XXXXXXXX)
chmod 700 "$tmp_root"
candidate="$tmp_root/$public_name"
private_home="$tmp_root/home"
mkdir -m 700 "$candidate" "$private_home" "$private_home/hooks" "$private_home/state"
cleanup() { rm -rf -- "$tmp_root"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Keep inherited identity, hooks, remotes and signing settings out of this repo.
while IFS= read -r variable; do
  unset "$variable"
done < <(compgen -A variable GIT_)
export HOME="$private_home"
export XDG_CONFIG_HOME="$private_home/config"
export XDG_STATE_HOME="$private_home/state"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null

git -C "$repo_root" archive --format=tar "$commit_sha" -- . \
  ':(exclude)HUMAN_TODO.md' ':(exclude).superpowers' \
  ':(exclude)docs/superpowers' ':(exclude)docs/AUDIT_REPORT.md' \
  | tar -xf - -C "$candidate"

# Candidate-only public identity: rewrite repository links/metadata to the
# public name (the old slug is built indirectly so this script does not
# match itself), clone from the default branch, and drop stale private
# history statements. Runtime identifiers are intentionally kept.
private_name=$(printf 'muse-browser-%s' bridge)
python3 - "$candidate" "$private_name" "$public_name" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
private_name, public_name = sys.argv[2], sys.argv[3]
self_rel = pathlib.Path("scripts/make-public-candidate.sh")
for path in sorted(root.rglob("*")):
    if not path.is_file() or path.is_symlink():
        continue
    rel = path.relative_to(root)
    if rel == self_rel:
        continue
    try:
        text = path.read_text(encoding="utf-8")
    except (UnicodeDecodeError, OSError):
        continue
    new = text.replace(private_name, public_name)
    if rel == pathlib.Path("README.md"):
        new = new.replace("git clone --branch release-prep ", "git clone ")
        new = new.replace(
            "For private review, clone `release-prep`.",
            "Clone the default branch.",
        )
    elif rel == pathlib.Path("docs/DECISIONS.md"):
        new = re.sub(r"^- \*\*History\.\*\* .*\n", "", new, flags=re.MULTILINE)
    elif rel == pathlib.Path("docs/CI_CD.md"):
        new = new.replace("(`release-prep` today)", "(`main` today)")
        new = new.replace("git switch release-prep", "git switch main")
        new = new.partition("\nPrivate-repository protections in effect:")[0].rstrip() + "\n"
    if new != text:
        path.write_text(new, encoding="utf-8")
PY
unset private_name

git -C "$candidate" init -q -b main --template=""
git -C "$candidate" config core.hooksPath "$private_home/hooks"
git -C "$candidate" config user.name "$author_name"
git -C "$candidate" config user.email "$author_email"
unset author_name author_email
case "$candidate_identity" in
  supplied) echo 'make-public-candidate: using supplied GitHub noreply identity (redacted)' ;;
  *) echo 'make-public-candidate: using neutral noreply identity' ;;
esac
unset candidate_identity
git -C "$candidate" config commit.gpgsign false
git -C "$candidate" config tag.gpgsign false
git -C "$candidate" config push.autoSetupRemote false

git -C "$candidate" add --force --all
git -C "$candidate" -c core.hooksPath="$private_home/hooks" commit -q -m 'Public candidate'

if ! (cd "$candidate" && PRIVATE_WORDS_FILE="$words_file" bash scripts/scan-private-words.sh) >/dev/null 2>&1; then
  echo 'make-public-candidate: private-word scan reported findings or failed (details redacted)' >&2
  exit 1
fi
if command -v gitleaks >/dev/null 2>&1; then
  if ! gitleaks detect --source "$candidate" --no-git --redact --exit-code 1 >/dev/null 2>&1; then
    echo 'make-public-candidate: gitleaks reported findings or failed (details redacted)' >&2
    exit 1
  fi
fi

run_check() {
  local label=$1
  shift
  echo "make-public-candidate: running $label"
  if ! (cd "$candidate" && "$@") >/dev/null 2>&1; then
    echo "make-public-candidate: $label failed" >&2
    exit 1
  fi
}

run_check 'npm ci' npm ci
run_check 'npm run build' npm run build
run_check 'npm test' npm test
echo 'make-public-candidate: running scripts/check.sh'
if ! (cd "$candidate" && PRIVATE_WORDS_FILE="$words_file" bash scripts/check.sh) >/dev/null 2>&1; then
  echo 'make-public-candidate: scripts/check.sh failed (details redacted)' >&2
  exit 1
fi

if [[ -n $(git -C "$candidate" status --porcelain --untracked-files=all) ]]; then
  echo 'make-public-candidate: candidate working tree is not clean' >&2
  exit 1
fi
if [[ $(git -C "$candidate" rev-list --count HEAD) != 1 ]]; then
  echo 'make-public-candidate: candidate must contain exactly one commit' >&2
  exit 1
fi
if [[ -n $(git -C "$candidate" remote) ]]; then
  echo 'make-public-candidate: candidate unexpectedly has a remote' >&2
  exit 1
fi
if [[ $(git -C "$candidate" rev-parse --abbrev-ref HEAD) != main ]]; then
  echo 'make-public-candidate: candidate must be on branch main' >&2
  exit 1
fi

if [[ -n $output_dir_abs ]]; then
  git -C "$candidate" config --unset core.hooksPath || {
    echo 'make-public-candidate: could not unset temporary hooks path' >&2
    exit 1
  }
  if ! mv -nT -- "$candidate" "$output_dir_abs"; then
    echo 'make-public-candidate: could not preserve candidate in --output-dir' >&2
    exit 1
  fi
  if [[ -L $output_dir_abs || ! -d $output_dir_abs || -e $candidate \
    || $(git -C "$output_dir_abs" rev-list --count HEAD) != 1 \
    || $(git -C "$output_dir_abs" rev-parse --abbrev-ref HEAD) != main \
    || -n $(git -C "$output_dir_abs" config --get core.hooksPath 2>/dev/null || true) ]]; then
    echo 'make-public-candidate: preserved candidate failed verification' >&2
    exit 1
  fi
fi

cleanup
trap - EXIT
if [[ -n $output_dir_abs ]]; then
  echo "make-public-candidate: PASS; private candidate verified and preserved at $output_dir_abs; nothing published"
else
  echo 'make-public-candidate: PASS; private candidate verified and removed; nothing published'
fi
