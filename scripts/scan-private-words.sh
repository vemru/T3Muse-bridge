#!/usr/bin/env bash
# Fail if any private word (one per line in the words file) appears in a
# tracked or unignored working file. The words themselves are never printed.
# A standalone "# review-next" marks just the following literal as advisory.
# Soft: absent words file is a note, not a failure (CI has no such file).
# Override location with PRIVATE_WORDS_FILE=/path/to/file.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

words_file="${PRIVATE_WORDS_FILE:-$HOME/.config/muse-laptop-bridge/private-words.txt}"

if [ ! -f "$words_file" ]; then
  echo "scan-private-words: note: private words file absent, skipping (soft)"
  exit 0
fi

files=()
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  while IFS= read -r -d '' f; do
    [ -f "$f" ] && files+=("$f")
  done < <(git ls-files --cached --others --exclude-standard -z)
else
  while IFS= read -r -d '' f; do
    [ -f "$f" ] && files+=("$f")
  done < <(find . \( -path './.git' -o -path './node_modules' -o -path './dist' \
    -o -path './.chrome-profile' -o -path './.playwright-mcp' \
    -o -path './.local' -o -path './coverage' \) -prune -o -type f -print0)
fi

failures=0
warnings=0
checked=0
review_next=0
while IFS= read -r word || [ -n "$word" ]; do
  word=$(printf '%s' "$word" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  advisory=$review_next
  review_next=0
  case "$word" in
    '# review-next') review_next=1; continue ;;
    ''|'#'*) continue ;;
  esac
  checked=$((checked + 1))
  matches=0
  for file in "${files[@]}"; do
    [[ ! -L "$file" ]] || continue
    # Keep private literals off the process command line. Never emit matching text.
    count=$(grep -FIc -f - -- "$file" <<<"$word")
    status=$?
    if (( status > 1 )); then
      echo "scan-private-words: read error at entry $checked" >&2
      exit 1
    fi
    matches=$((matches + count))
  done
  if (( matches > 0 )); then
    if (( advisory )); then
      warnings=$((warnings + matches))
      echo "scan-private-words: REVIEW entry $checked ($matches matches)"
    else
      failures=$((failures + matches))
      echo "scan-private-words: BLOCK entry $checked ($matches matches)"
    fi
  fi
done < "$words_file" || exit 1

if (( checked == 0 || failures > 0 )); then
  echo "scan-private-words: FAIL ($checked entries, $failures blocking, $warnings advisory)"
  exit 1
fi
echo "scan-private-words: PASS ($checked entries, $failures blocking, $warnings advisory)"
