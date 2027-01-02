// Fixed SSH-side adapter. The privileged helper sees neither SSH nor application secrets.
export const nginxProgram = String.raw`
nginx_command = ['/usr/bin/sudo', '-n', '/usr/local/sbin/springbok-nginx']

def nginx_request(binding, desired=None, apply=False):
    target = dict(connection=plan['connection'],instance=instance,project=project,app=profile['id'],port=plan['port'])
    data = dict(target=target,site=binding['site'],baseline=binding['baseline'],apply=apply,
        version=desired and desired['version'],expectedHash=desired and desired['expectedHash'])
    return (json.dumps(data)+'\n').encode()

def nginx_read(binding, desired=None):
    result = subprocess.run(nginx_command, input=nginx_request(binding,desired), env=env,
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=16)
    value = json.loads(result.stdout)
    if desired is None:
        need(value['status'] == 'current')
        return value['current']
    need(value.pop('status') == 'preview')
    return value

def nginx_service(ids, expected):
    image_id, _, _, refs, labels = image_metadata(images[app])
    need(image_matches(images[app],refs) and image_id == docker('inspect','--type','container','--format','{{.Image}}',ids[app]))
    commit = release_labels(labels or {})['commit']
    need(re.fullmatch('[a-f0-9]{40}',commit) and (not expected or commit == expected))
    if app == 'gateway':
        need(read_limits(ids[app]) == body_profile(128))
        check_api(ids[app],api_config()[0])
    return commit

def nginx_check(ids):
    global code
    code = 'NGINX_CHECK_FAILED'
    if mode == 'nginx':
        commit = nginx_service(ids,None)
        return dict(status='ready',current=nginx_read(request['binding']),commit=commit)
    n = plan['nginx']
    desired = n['desired']
    need(plan['action'] in ('nginx','verify','update') and desired['version'] in n['binding']['versions'])
    nginx_service(ids,None if plan['action'] == 'update' else desired['commit'])
    diff = nginx_read(n['binding'],desired)
    if 'before' in n:
        need(diff == dict(before=n['before'],after=n['after']))
    return dict(status='ready',nginx=diff)

def nginx_reconcile(proof):
    n = plan['nginx']
    restored = proof['result']['status'] == 'restored'
    target = n['before' if restored else 'after']
    nginx_service(proof['ids'],None if restored else n['desired']['commit'])
    need(nginx_read(n['binding']) == target and proof['result']['nginxHash'] == target['hash'])

def nginx_reply(proc):
    import select
    need(select.select([proc.stdout],[],[],60)[0])
    return json.loads(proc.stdout.readline(1024))

def nginx_apply(old, baseline, receipt):
    global code, started
    n = plan['nginx']
    task = plan['taskId']
    code = 'NGINX_UNCONFIRMED'
    started = True
    write(root/(task+'.started'),task)
    proof = None
    if plan['action'] != 'verify':
        with subprocess.Popen(nginx_command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,env=env,bufsize=0) as proc:
            proc.stdin.write(nginx_request(n['binding'],n['desired'],True))
            value = nginx_reply(proc)
            if value == dict(status='staged',current=n['after']):
                try:
                    proof = nginx_commit(old,baseline)
                except (ValueError, subprocess.CalledProcessError):
                    # A confirmed failure can be closed only if the previous
                    # containers, exact configuration and live service still match.
                    if code == 'COMPOSE_UNCONFIRMED': raise
                finally:
                    proc.stdin.write(b'commit\n' if proof else b'abort\n')
                    value = nginx_reply(proc)
            need(proc.wait(timeout=5) == 0)
        if value == dict(status='restored',current=n['before']):
            images[app] = profile['repository']+'@'+plan['previous']
            proof = nginx_proof(old,baseline,True)
        else:
            need(proof and value == dict(status='applied',current=n['after']))
    else:
        proof = nginx_commit(old,baseline)
    code = 'RECEIPT_WRITE_FAILED'
    write(receipt,json.dumps(proof))
    sync_directory(root)
    return proof['result']

def nginx_commit(old, baseline):
    if plan['action'] == 'update':
        match()
        need(inventory() == old)
        if baseline: need(gateway_config(old[app]) == baseline)
        images[app] = profile['repository']+'@'+plan['image']
        services = {s:{'image':image, 'labels':{'springbok.instance':instance}} for s,image in images.items()}
        write(override,json.dumps({'services':services}))
        compose('up','-d','--no-build','--pull','never','--wait','--wait-timeout','150','--no-deps',app)
    return nginx_proof(old,baseline,False)

def nginx_proof(old, baseline, restored):
    global code
    match()
    code = 'POSTCHECK_FAILED'
    ids = inventory()
    need(all(ids[s] == cid for s,cid in old.items() if s != app or restored or plan['action'] != 'update'))
    if baseline: need(gateway_config(ids[app]) == baseline)
    n = plan['nginx']
    nginx_service(ids,None if restored else n['desired']['commit'])
    result = dict(status='restored' if restored else 'healthy',taskId=plan['taskId'],instance=instance,
        image=plan['previous' if restored else 'image'],nginxHash=n['before' if restored else 'after']['hash'])
    proof = dict(plan=plan,ids=ids,result=result)
    if baseline: proof['gatewayConfig'] = baseline
    return proof
`;
