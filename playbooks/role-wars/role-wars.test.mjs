// Run the checked-in cluster update playbooks with local inventory aliases and a
// fixture collection role that checks the arguments it receives.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const directory = import.meta.dirname;
const filenames = ['Artemis-core.war', 'Artemis-buildagent.war', 'Artemis.war'];

test('select and verify systemd WARs before the cluster update role runs', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'artemis-role-wars-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'ansible.cfg'), '[defaults]\n');

    const manifest = filenames.map((name) => createHash('sha256').update(name).digest('hex') + '  ' + name).join('\n') + '\n';
    for (const name of filenames) await writeFile(join(dir, name), name);
    await writeFile(join(dir, 'SHA256SUMS'), manifest);

    let base;
    let manifestAvailable = true;
    let githubDigestCorrect = true;
    const server = createServer((request, response) => {
        if (request.url === '/SHA256SUMS') {
            response.statusCode = manifestAvailable ? 200 : 404;
            return response.end(manifestAvailable ? manifest : '');
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(
            JSON.stringify({
                assets: filenames.map((name) => ({
                    name,
                    size: name.length,
                    browser_download_url: base + '/' + name,
                    digest: githubDigestCorrect ? 'sha256:' + createHash('sha256').update(name).digest('hex') : null,
                })),
            }),
        );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    base = 'http://127.0.0.1:' + server.address().port;

    const collectionRoot = join(dir, 'collections');
    const roleTasks = join(collectionRoot, 'ansible_collections/ls1intum/artemis/roles/artemis/tasks');
    await mkdir(roleTasks, { recursive: true });
    const inventory = join(dir, 'hosts');
    const marker = join(dir, 'called');
    async function setup(cluster, malformed = '') {
        const core = cluster + '_core';
        const agent = cluster + (cluster === 'artemis_production' ? '_buildagent' : '_agents');
        await writeFile(inventory, `[${core}]\ncore1\n[${agent}]\nagent1\n${malformed}\n[${cluster}_nodes:children]\n${core}\n${agent}\n[other_cluster]\nother1\n[all:vars]\nansible_connection=local\n`);
    }
    await writeFile(
        join(roleTasks, 'main.yml'),
        `
- ansible.builtin.assert:
    that:
      - download_artemis_application and restart_artemis
      - artemis_version == (artemis_release if artemis_release is defined else artemis_war_directory ~ '/' ~ expected)
      - artemis_release is not defined or artemis_war_url == artemis_release_base ~ '/' ~ expected
      - artemis_war_checksum == 'sha256:' ~ (expected | hash('sha256'))
  vars:
    expected: "{{ 'Artemis.war' if artemis_universal_rollback | default(false) | bool else 'Artemis-' ~ ('core' if inventory_hostname == 'core1' else 'buildagent') ~ '.war' }}"
- ansible.builtin.copy:
    content: reached
    dest: "${marker}"
  run_once: true
`,
    );
    async function deploy(cluster, inputs, options = []) {
        const updateFile = cluster === 'artemis_production' ? 'production-nodes-version-update.yml' : 'nodes-version-update.yml';
        await run(
            'ansible-playbook',
            [
                ...options,
                '-i',
                inventory,
                join(directory, 'deploy-role-wars.yml'),
                '-e',
                '@' + join(directory, 'role-wars.yml'),
                '-e',
                JSON.stringify({
                    artemis_cluster: cluster,
                    artemis_update_playbook: join(directory, '..', cluster.replace('_', '-'), updateFile),
                    artemis_release_base: base,
                    artemis_release_metadata_url: base + '/release',
                    ...inputs,
                }),
            ],
            { cwd: dir, env: { ...process.env, ANSIBLE_CONFIG: join(dir, 'ansible.cfg'), ANSIBLE_COLLECTIONS_PATH: collectionRoot } },
        );
    }
    for (const cluster of ['artemis_staging1', 'artemis_staging2', 'artemis_production']) {
        await setup(cluster);
        await deploy(cluster, { artemis_war_directory: dir });
    }
    await deploy('artemis_production', { artemis_war_directory: dir, artemis_universal_rollback: true });
    await deploy('artemis_production', { artemis_war_directory: dir }, ['--limit', 'localhost,agent1']);
    await deploy('artemis_production', { artemis_war_directory: dir }, ['--tags', 'preflight', '--limit', 'localhost,agent1']);
    await deploy('artemis_production', { artemis_release: '10.10' });
    await deploy('artemis_production', { artemis_release: '10.8', artemis_universal_rollback: true });
    manifestAvailable = false;
    await deploy('artemis_production', { artemis_release: '10.7', artemis_universal_rollback: true });
    assert.equal(await readFile(marker, 'utf8'), 'reached');
    await rm(marker);

    async function rejectsBeforeRestart(inputs) {
        await assert.rejects(deploy('artemis_production', inputs));
        await assert.rejects(readFile(marker), { code: 'ENOENT' });
    }
    // Ansible otherwise exits successfully when only the controller matches the limit.
    await assert.rejects(deploy('artemis_production', { artemis_war_directory: dir }, ['--limit', 'localhost,other1']));
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    for (const limit of ['agent1', 'other1']) {
        await assert.rejects(deploy('artemis_production', { artemis_war_directory: dir }, ['--tags', 'preflight', '--limit', limit]), {
            stdout: /Include localhost and at least one node/,
        });
    }
    await assert.rejects(
        deploy(
            'artemis_production',
            { artemis_war_directory: dir, artemis_update_playbook: join(directory, '../artemis-production/production-nodes-stop-artemis.yml') },
            ['--tags', 'preflight'],
        ),
        { stdout: /The selected cluster requires .*production-nodes-version-update/ },
    );
    // A JSON/YAML number loses significant digits in tags like 10.10.
    await rejectsBeforeRestart({ artemis_release: 10.1, artemis_universal_rollback: true });
    await rejectsBeforeRestart({ artemis_war_directory: '.' });
    // Limiting a play to a node skips localhost. The update play must fail before it can install a WAR.
    await assert.rejects(deploy('artemis_production', { artemis_war_directory: dir }, ['--limit', 'core1']));
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    await rejectsBeforeRestart({ artemis_release: '10.9' });
    githubDigestCorrect = false;
    await rejectsBeforeRestart({ artemis_release: '10.7', artemis_universal_rollback: true });
    await setup('artemis_production', 'core1');
    await rejectsBeforeRestart({ artemis_war_directory: dir });
    await setup('artemis_production');
    await writeFile(join(dir, 'Artemis-core.war'), 'wrong bytes');
    await rejectsBeforeRestart({ artemis_war_directory: dir });
    await writeFile(join(dir, 'Artemis-core.war'), 'Artemis-core.war');
    await rm(join(dir, 'Artemis-buildagent.war'));
    await rejectsBeforeRestart({ artemis_war_directory: dir });
});
