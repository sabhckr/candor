// Runs in the Jenkins of scripts/jenkins-local.sh (deploy/jenkins). It builds one trusted
// branch only. Do not make it build pull requests: this job can use Docker on its host, and
// the repository is public, so a stranger's pull request would run there.
pipeline {
  agent any
  options {
    timestamps()
    timeout(time: 60, unit: 'MINUTES')
  }
  parameters { booleanParam(name: 'FULL_TESTS', defaultValue: false, description: 'Also run every test on this machine') }
  environment {
    DOCKER_BUILDKIT = '1'
    TAG = "${env.GIT_COMMIT.take(12)}"
    NS = 'candor-local'
  }
  stages {
    // GitHub has already run every test on this commit, so a small machine does not have to
    // repeat them. Tick FULL_TESTS to run them here as well (needs about 4 GB of memory).
    stage('Checks passed on GitHub') {
      steps {
        sh '''
          for job in backend web; do
            result=waiting
            for i in $(seq 40); do
              result=$(curl -fsS "https://api.github.com/repos/sabhckr/candor/commits/$GIT_COMMIT/check-runs?check_name=$job" |
                       sed -n 's/^ *"conclusion": *"\\{0,1\\}\\([a-z_]*\\).*/\\1/p' | head -1)
              case "$result" in success|failure|cancelled|timed_out|skipped) break ;; esac
              sleep 30
            done
            echo "$job: ${result:-no result}"
            [ "$result" = success ] || exit 1
          done
        '''
      }
    }
    stage('Full tests here') {
      when { expression { params.FULL_TESTS } }
      steps {
        sh 'docker build --target test --build-context repo=. -t candor-api:test backend'
        sh 'docker build --target test web'
      }
    }
    stage('Build images') {
      steps {
        sh 'docker build -t candor-api:$TAG backend'
        sh 'docker build -t candor-web:$TAG web'
      }
    }
    stage('Deploy to the local cluster') {
      steps {
        sh '''
          sed -i "s/newTag: .*/newTag: $TAG }/" deploy/k8s/overlays/local/kustomization.yaml
          kubectl apply -k deploy/k8s/overlays/local
          if ! { kubectl -n $NS rollout status deployment/api --timeout=240s &&
                 kubectl -n $NS rollout status deployment/web --timeout=240s; }; then
            kubectl -n $NS get pods
            echo "The release did not start. Putting the previous version back."
            kubectl -n $NS rollout undo deployment/api
            kubectl -n $NS rollout undo deployment/web
            exit 1
          fi
          # Through the website to the API and its database.
          kubectl -n $NS exec deployment/web -- node -e "fetch('http://web/api/health').then(async r=>{const t=await r.text();console.log(r.status,t);process.exit(r.ok?0:1)})"
        '''
      }
    }
    // Off until PRODUCTION_CONTEXT is set in Jenkins and that cluster is in its kubeconfig.
    // It releases the images GitHub Actions published for this same commit.
    stage('Release to production') {
      when { expression { env.PRODUCTION_CONTEXT } }
      steps {
        input message: "Release ${env.TAG} to production? Not while an exam is running.", ok: 'Release'
        sh '''
          sed -i "s/newTag: .*/newTag: $GIT_COMMIT }/" deploy/k8s/overlays/production/kustomization.yaml
          kubectl --context "$PRODUCTION_CONTEXT" apply -k deploy/k8s/overlays/production
          kubectl --context "$PRODUCTION_CONTEXT" -n candor rollout status deployment/api --timeout=300s
          kubectl --context "$PRODUCTION_CONTEXT" -n candor rollout status deployment/web --timeout=300s
        '''
      }
    }
  }
  post { always { sh 'docker image prune -f >/dev/null || true' } }
}
