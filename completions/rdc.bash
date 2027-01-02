_rdc_complete() {
 local current="${COMP_WORDS[COMP_CWORD]}"
 local choices='init login whoami logout ce ca rdb mdb secret secrets envault update completion version help --help --version --api-url'
 case "${COMP_WORDS[1]}" in
  secret|secrets|envault) choices='configure status list set delete restore history rollback download run --workspace --group --environment --scope --from-file --description --yes --limit --json --format --output --stdout --force --api-url --help' ;;
  init) choices='--workspace --group --environment --yes --api-url --help' ;;
  ce) choices='redeploy start stop restart domain list add remove verify set-port enable disable set-primary --project --image-tag --port --yes --wait --timeout --json --api-url --help' ;;
  ca) choices='init deploy domain list add remove verify set-primary --yes --project --app --all --name --directory --create --region --cpu --memory --no-wait --timeout --json --api-url --help' ;;
  rdb|mdb) choices='options create allow revoke allowlist --project --expire --no-expire --name --ip --plan --server --engine-version --yes --wait --timeout --json --api-url --help' ;;
  completion) choices='bash zsh fish' ;;
 esac
 COMPREPLY=( $(compgen -W "$choices" -- "$current") )
}
complete -F _rdc_complete rdc
