// Included in the fixed SSH program. Never take env names or raw bytes from the client.
export const bodyLimitProgram = String.raw`
def body_profile(mib):
    need(type(mib) is int and mib in (50, 128))
    size = str(mib * 1024 * 1024)
    return dict(GATEWAY_MAX_REQUEST_BODY_BYTES=size,
        GATEWAY_MAX_BODY_RESPONSES=size, GATEWAY_MAX_BODY_CHAT_COMPLETIONS='52428800')

def read_limits(cid):
    values = api_config()[1]
    # Refuse to recreate a legacy instance whose objects may still live in the container.
    need(values.get('AI_GATEWAY_OBJECT_STORAGE_DRIVER') == 'local' and
        values.get('AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR') == '/data/objects')
    data = json.loads(docker('inspect','--type','container',cid))[0]
    runtime = dict(entry.split('=', 1) for entry in data['Config']['Env'])
    keys = body_profile(50).keys()
    managed = {k:values[k] for k in keys if k in values}
    need(managed in ({}, body_profile(50), body_profile(128)))
    need(all(runtime.get(k) == values.get(k) for k in keys))
    need(all(runtime.get(k) == values[k] for k in (
        'AI_GATEWAY_OBJECT_STORAGE_DRIVER','AI_GATEWAY_OBJECT_STORAGE_LOCAL_DIR')))
    return managed
`;
