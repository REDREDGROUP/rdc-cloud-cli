complete -c rdc -f -a 'login whoami logout ce redeploy start stop restart rdb mdb options create secret secrets envault configure status trust list set delete restore history rollback download run update completion version help'
complete -c rdc -l workspace -r
complete -c rdc -l group -r
complete -c rdc -l environment -r
complete -c rdc -l scope -r -a 'application shared workspace-defaults'
complete -c rdc -l from-file -r
complete -c rdc -l description -r
complete -c rdc -l yes
complete -c rdc -l limit -r
complete -c rdc -l format -r -a 'dotenv json'
complete -c rdc -l output -r
complete -c rdc -l stdout
complete -c rdc -l force
complete -c rdc -l help
complete -c rdc -l project -r
complete -c rdc -l json
complete -c rdc -l image-tag -r
complete -c rdc -l wait
complete -c rdc -l timeout -r
complete -c rdc -l plan -r
complete -c rdc -l server -r
complete -c rdc -l engine-version -r
