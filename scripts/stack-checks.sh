#!/usr/bin/env bash
# Shared stack checks for pinned tool floors and repository shell scripts.
# Called by both pre-commit hooks (against a staged index copy) and package
# scripts (at pre-push), so tool pins, scope, and flags stay in one place and
# every missing, stale, or overridden binary fails closed.
set -euo pipefail

# shellcheck source=.githooks/lib/tools.sh
. ".githooks/lib/tools.sh"

readonly MISE_CONFIG='mise.toml'
readonly PACKAGE_MANIFEST='package.json'
readonly TEMPLATE_SETUP='scripts/setup-hooks'
readonly MISE_TOOLS=(node shellcheck shfmt)
readonly SHELLCHECK_FLAGS=(--norc --external-sources --source-path=SCRIPTDIR:. --severity=style)
readonly SHFMT_FLAGS=(-d -i 0)
readonly FIND_PRUNE_DIRS=(./.git ./node_modules ./.local ./dist ./upstream)
# Prevent mise shims from triggering unprompted network installs during floor checks.
readonly MISE_NO_AUTOINSTALL_ENV=(
	MISE_AUTO_INSTALL=0
	MISE_NOT_FOUND_AUTO_INSTALL=0
	MISE_EXEC_AUTO_INSTALL=0
	MISE_YES=0
)

STACK_TMP_FILE=''
# shellcheck disable=SC2329 # invoked by trap
cleanup_tmp() {
	case "$STACK_TMP_FILE" in
	*/stack-shell-paths.*) rm -f -- "$STACK_TMP_FILE" ;;
	esac
}
trap cleanup_tmp EXIT
trap 'cleanup_tmp; exit 130' INT
trap 'cleanup_tmp; exit 143' TERM

# Read one exact X.Y.Z version pin from the [tools] section of mise.toml.
mise_tool_version() {
	local tool="$1" version
	if [ ! -r "$MISE_CONFIG" ]; then
		echo "stack-checks: $MISE_CONFIG is missing or unreadable" >&2
		return 1
	fi
	version=$(awk -v key="$tool" '
		/^[[:space:]]*\[/ {
			in_tools = ($0 ~ /^[[:space:]]*\[tools\][[:space:]]*(#.*)?$/)
			next
		}
		in_tools && $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
			if (match($0, /"[0-9]+\.[0-9]+\.[0-9]+"/)) {
				val = substr($0, RSTART + 1, RLENGTH - 2)
				print val
				found = 1
				exit
			}
		}
		END { if (!found) exit 1 }
	' "$MISE_CONFIG") || {
		echo "stack-checks: tool pin for '$tool' missing or invalid in $MISE_CONFIG" >&2
		return 1
	}
	printf '%s\n' "$version"
}

# Verify a binary is on PATH and meets its pinned X.Y.Z floor without
# triggering automatic installs via mise shims.
require_pinned_tool() {
	local check="$1" tool="$2" min="$3" hint="$4" out version
	if ! command -v "$tool" >/dev/null 2>&1; then
		echo "❌ $check: $tool not found; $hint" >&2
		return 1
	fi
	out=$(env "${MISE_NO_AUTOINSTALL_ENV[@]}" "$tool" --version 2>/dev/null) || {
		echo "❌ $check: '$tool --version' failed; $hint" >&2
		return 1
	}
	version=$(
		awk '
		{
			if (match($0, /[0-9]+\.[0-9]+\.[0-9]+/)) {
				print substr($0, RSTART, RLENGTH)
				found = 1
				exit
			}
		}
		END { if (!found) exit 1 }
	' <<EOF
$out
EOF
	) || {
		echo "❌ $check: cannot read exact X.Y.Z version for $tool from stdout; $hint" >&2
		return 1
	}
	if ! version_ge "$version" "$min"; then
		echo "❌ $check: $tool $version is older than the minimum $min; $hint" >&2
		return 1
	fi
}

require_mise_tool() {
	local check="$1" tool="$2" min
	min=$(mise_tool_version "$tool") || return 1
	require_pinned_tool "$check" "$tool" "$min" \
		"install $tool >= $min (see $MISE_CONFIG), e.g. mise install $tool"
}

# Select repo-owned shell scripts while skipping shared hook template files in
# .githooks/lib/ (owned by template sync).
is_repo_shell_path() {
	case "$1" in
	.githooks/lib/* | upstream/*) return 1 ;;
	.githooks/*.d/* | "$TEMPLATE_SETUP") return 0 ;;
	esac
	has_extension "$1" ' sh bash '
}

# Classify NUL-delimited staged paths so pre-commit runs shell checks only when
# a commit touches shell scripts or the tool-pin/hook helper files they rely on.
staged_targets() {
	local staged_file="${1:-}" path run_sh=0
	if [ -z "$staged_file" ] || [ ! -r "$staged_file" ]; then
		echo "stack-checks: staged path list missing or unreadable" >&2
		return 1
	fi
	while IFS= read -r -d '' path; do
		case "$path" in
		"$MISE_CONFIG" | scripts/stack-checks.sh | .githooks/lib/tools.sh)
			run_sh=1
			;;
		*)
			if is_repo_shell_path "$path"; then
				run_sh=1
			fi
			;;
		esac
	done <"$staged_file"
	if [ "$run_sh" -eq 1 ]; then
		printf 'sh\n'
	fi
}

# Read the pnpm pin from package.json packageManager so pnpm stays single-sourced.
package_manager_pnpm_version() {
	local version
	version=$(env "${MISE_NO_AUTOINSTALL_ENV[@]}" node -e '
		const fs = require("node:fs");
		const pm = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).packageManager;
		const m = typeof pm === "string" ? /^pnpm@([0-9]+\.[0-9]+\.[0-9]+)$/.exec(pm) : null;
		if (!m) process.exit(1);
		console.log(m[1]);
	' "$PACKAGE_MANIFEST") || {
		echo "stack-checks: pnpm pin missing or invalid in $PACKAGE_MANIFEST packageManager" >&2
		return 1
	}
	printf '%s\n' "$version"
}

check_tools() {
	local tool pnpm_min
	for tool in "${MISE_TOOLS[@]}"; do
		require_mise_tool stack-tools "$tool" || return 1
	done
	pnpm_min=$(package_manager_pnpm_version) || return 1
	require_pinned_tool stack-tools pnpm "$pnpm_min" \
		"install pnpm >= $pnpm_min (see $PACKAGE_MANIFEST packageManager)"
}

check_shell() {
	local path dir
	local -a lint_files=() fmt_files=() prune_args=()
	require_mise_tool shell-lint shellcheck
	require_mise_tool shell-lint shfmt

	STACK_TMP_FILE=$(mktemp "${TMPDIR:-/tmp}/stack-shell-paths.XXXXXX") || return 1
	# In a git checkout with tracked files, check tracked scripts; in a brand-new
	# checkout before the initial commit or in a pre-commit scratch copy (no .git),
	# fall back to scanning repo files excluding ignored/local paths.
	if [ -e .git ] && [ -n "$(git ls-files -- scripts/stack-checks.sh)" ]; then
		git ls-files -z >"$STACK_TMP_FILE" || return 1
	else
		for dir in "${FIND_PRUNE_DIRS[@]}"; do
			if [ "${#prune_args[@]}" -gt 0 ]; then
				prune_args+=(-o)
			fi
			prune_args+=(-path "$dir")
		done
		find . \( "${prune_args[@]}" \) -prune -o -type f -print0 >"$STACK_TMP_FILE" || return 1
	fi

	while IFS= read -r -d '' path; do
		path=${path#./}
		case "$path" in
		.githooks/commit-msg.d/90-owner-dco | .githooks/pre-push.d/90-owner-dco) continue ;;
		esac
		is_repo_shell_path "$path" || continue
		lint_files+=("$path")
		if [ "$path" != "$TEMPLATE_SETUP" ]; then
			fmt_files+=("$path")
		fi
	done <"$STACK_TMP_FILE"

	if [ "${#lint_files[@]}" -eq 0 ] || [ "${#fmt_files[@]}" -eq 0 ]; then
		echo "stack-checks: no repository shell scripts found" >&2
		return 1
	fi

	env -u SHELLCHECK_OPTS shellcheck "${SHELLCHECK_FLAGS[@]}" -- "${lint_files[@]}"
	shfmt "${SHFMT_FLAGS[@]}" -- "${fmt_files[@]}"
}

case "${1:-}" in
tools) check_tools ;;
sh) check_shell ;;
staged-targets) staged_targets "${2:-}" ;;
*)
	echo "usage: $(basename -- "$0") <tools|sh|staged-targets <file>>" >&2
	exit 2
	;;
esac
