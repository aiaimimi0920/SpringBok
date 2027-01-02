// The child inherits the request in memory. No command, key or bootstrap input is spooled.
export const backgroundProgram = String.raw`
def attempt():
    try:
        return locked_run()
    except Exception:
        failure = dict(status='unconfirmed' if started else 'unstarted',code=code)
        if mode == 'apply' and started:
            failure.update(taskId=plan['taskId'], instance=instance, image=plan['image'])
        return failure

def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def background():
    global mode
    import signal
    original = request['plan']
    task = original['taskId']
    need(re.fullmatch('[a-f0-9-]{36}', task))
    owned(home, True)
    job = home/('.springbok-job-'+task)
    binding = hashlib.sha256(json.dumps(original,sort_keys=True).encode()).hexdigest()
    pending = dict(status='pending',taskId=task)
    if mode == 'dispatch' and not os.path.lexists(job):
        # mkdir is the exclusive claim. Even a crash before fork cannot authorize a replay.
        job.mkdir(mode=0o700)
        write(job/'binding', binding)
        sync_directory(job)
        sync_directory(home)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        if os.fork():
            return pending
        try:
            os.setsid()
            null = os.open(os.devnull,os.O_RDWR)
            for fd in range(3): os.dup2(null,fd)
            os.close(null)
            mode = 'apply'
            result = attempt()
            write(job/'partial',json.dumps(dict(binding=binding,result=result)))
            os.replace(job/'partial',job/'result')
            sync_directory(job)
        finally:
            os._exit(0)
    owned(job, True)
    need(owned(job/'binding').read_text(encoding='utf8') == binding)
    if mode == 'dispatch' or not os.path.lexists(job/'result'):
        return pending
    record = read(job/'result')
    need(record['binding'] == binding)
    result = record['result']
    if result['status'] in ('healthy','restored'):
        mode = 'reconcile'
        need(locked_run() == result)
    return dict(status='finished',taskId=task,result=result)

if mode in ('dispatch','collect'):
    try:
        print(json.dumps(background()))
    except Exception:
        print(json.dumps(dict(status='unavailable')))
else:
    print(json.dumps(attempt()))
`;
