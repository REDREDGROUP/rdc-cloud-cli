_rdc_complete() {
 local current="${COMP_WORDS[COMP_CWORD]}"
 local choices='login whoami logout ce rdb mdb secret secrets envault update version completion --help --version --api-url'
 case "${COMP_WORDS[1]}" in
  secret|secrets|envault) choices='configure download runtime --workspace --group --environment --scope --format --output --stdout --force --api-url --help' ;;
  ce) choices='redeploy start stop restart --project --image-tag --wait --timeout --json --api-url --help' ;;
  rdb|mdb) choices='options create --project --plan --server --engine-version --yes --wait --timeout --json --api-url --help' ;;
  completion) choices='bash zsh fish' ;;
 esac
 COMPREPLY=( $(compgen -W "$choices" -- "$current") )
}
complete -F _rdc_complete rdc
