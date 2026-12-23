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
    stage('Deploy to the local cluster') { steps { sh 'deploy/release.sh local $TAG' } }
    // Off until PRODUCTION_CONTEXT is set in Jenkins and that cluster is in its kubeconfig.
    // It releases the images GitHub Actions published for this same commit.
    stage('Release to production') {
      when { expression { env.PRODUCTION_CONTEXT } }
      steps {
        input message: "Release ${env.TAG} to production? Not while an exam is running.", ok: 'Release'
        sh 'deploy/release.sh production "$GIT_COMMIT" "$PRODUCTION_CONTEXT"'
      }
    }
  }
  post { always { sh 'docker image prune -f >/dev/null || true' } }
}
