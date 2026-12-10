# Helios Runner Playbooks

[Helios](https://github.com/ls1intum/Helios) deploys Artemis commits to the pilot environments through Helios Runner, an agent that runs these playbooks from a clone of this repository.
The agent uses the clone as working directory, so `ansible.cfg` and `hosts` of this repository apply.

| Environment                      | Playbook                       | `--limit`                |
|----------------------------------|--------------------------------|--------------------------|
| `artemis-test1.artemis.cit.tum.de` | `artemis-tests-deploy.yml`     | `artemistest1`           |
| `staging1.artemis.cit.tum.de`      | `artemis-staging1-deploy.yml`  | `artemis_staging1_nodes` |

`artemis-tests-deploy.yml` works for every Docker-based test server in `artemistests`; `--limit` selects the server.

## How the agent calls the playbooks

```sh
ansible-playbook playbooks/helios-runner/<playbook> -i hosts --limit <inventory_group> \
  -e artifact_ref=<40-hex commit SHA> -e environment=<Helios environment name>
```

`VAULT_ADDR` and `VAULT_TOKEN` come from the environment of the agent: a short-lived token of an AppRole with read access to `artemis/data/test/*`.

- `artifact_ref` is the full 40-character lowercase commit SHA. Anything else fails before a host is contacted.
- `environment` is a reserved name in Ansible. The playbooks ignore it, and Ansible prints a warning about it.
- Both playbooks check on the controller that the build of the commit exists and fail before touching a target if it does not.
- A failed deployment ends with a non-zero exit code.

## Test servers: `artemis-tests-deploy.yml`

1. Checks that `ghcr.io/ls1intum/artemis:sha-<commit>` exists, with an anonymous GHCR pull token.
2. Connects as the deployment user (`artemis_deployment_user_name`, `deployment`) and runs the command its sudoers rule permits:

   ```sh
   sudo /usr/bin/bash /opt/artemis/artemis-docker.sh restart sha-<commit> <commit>
   ```

The script checks out the compose files of the commit and pulls the image before it stops the running containers.
Passing the commit instead of a branch requires the `artemis-docker.sh` of the [Artemis collection](https://github.com/ls1intum/artemis-ansible-collection) that accepts a commit SHA.
Roll it out with `ansible-playbook playbooks/artemis-tests/artemis-tests.yml --limit <server>` after updating the collection.

| Variable                    | Default        | Meaning                                                                                |
|-----------------------------|----------------|----------------------------------------------------------------------------------------|
| `helios_test_server_images` | `["artemis"]`  | Images under `ghcr.io/ls1intum/` that must have the tag `sha-<commit>`                 |

## Staging 1: `artemis-staging1-deploy.yml`

1. Reads a GitHub token from Vault.
2. Lists the runs of `.github/workflows/ci.yml` in `ls1intum/Artemis` for the commit, newest first, and selects the first non-expired artifact named `Artemis-role-wars`, or else `Artemis.war`.
3. Downloads the artifact into a temporary directory on the controller, checks its digest and unpacks it.
4. Runs `ls1intum.artemis.artemis` like `playbooks/artemis-staging1/nodes-version-update.yml`, with `artemis_version` set to that directory.
   The collection gives each node its WAR (`artemis_war_variant: auto`) and verifies it against `SHA256SUMS` before any service stops.
5. Removes the temporary directory, also after a failure.

`Artemis-role-wars` holds `Artemis-core.war`, `Artemis-buildagent.war` and `SHA256SUMS`.
Commits from before the role-specific WARs only have `Artemis.war`. The playbook then deploys that universal WAR to every node with `artemis_war_variant: universal`.

| Variable                         | Default                     | Meaning                                         |
|----------------------------------|-----------------------------|-------------------------------------------------|
| `helios_github_token_vault_path` | `artemis/data/test/github`  | Vault path of the GitHub token                  |
| `helios_github_token_vault_key`  | `actions_read_token`        | Key of the token at that path                   |
| `helios_war_artifact_names`      | `["Artemis-role-wars", "Artemis.war"]` | Artifact names, in order of preference |

The token needs read-only access to Actions of `ls1intum/Artemis` (`actions:read`).
The playbook never logs it and sends it only to `api.github.com`, not to the storage host that serves the download.

The controller needs `rsync` (the collection copies the WAR with `ansible.posix.synchronize`), the `community.hashi_vault` collection and the `hvac` Python package.
The SSH user for the staging nodes needs passwordless sudo, as for `nodes-version-update.yml`.

## Running the playbooks manually

Log in to Vault first (see [Secrets Management](../../README.md#secrets-management)).
Use the SHA of a commit whose image or CI artifact exists.

```sh
# Test Server 1, as your own user instead of the deployment user
ansible-playbook playbooks/helios-runner/artemis-tests-deploy.yml -i hosts --limit artemistest1 \
  -e artifact_ref=<sha> -e ansible_user=<TUMID>

# Staging 1
ansible-playbook playbooks/helios-runner/artemis-staging1-deploy.yml -i hosts --limit artemis_staging1_nodes \
  -e artifact_ref=<sha>
```

Both commands deploy to the real environment.
To try only the controller-side checks, pass a SHA without a build, for example `0000000000000000000000000000000000000000`: the playbooks stop with a clear error before contacting a target.
