# Local CI: `make ci-local` maps changed files to the checks they owe, runs them
# and posts the gh-signoff `signoff` status when they pass (SIGNOFF=0 skips it).
BASE ?= origin/main
.PHONY: ci-local ci-local-map ci-local-status signoff
ci-local:
	node scripts/ci-local.mjs --base "$(BASE)" $(if $(filter 0,$(SIGNOFF)),--no-signoff,)
ci-local-map:
	node scripts/ci-local.mjs --map --base "$(BASE)" $(if $(JSON),--json,)
ci-local-status:
	node scripts/ci-local.mjs --status
signoff:
	gh signoff
