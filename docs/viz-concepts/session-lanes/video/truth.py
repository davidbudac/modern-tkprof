import re,glob,json,sys
d,out=sys.argv[1:3]
hf=glob.glob(d+'/*holder.trc')[0]
cur=None; hold=[]; start=None; lines=open(hf,errors='replace').read().split('\n')
for i,l in enumerate(lines):
    m=re.match(r'PARSING IN CURSOR #(\d+)',l)
    if m: 
        c=m[1]
        if lines[i+1].startswith('UPDATE MTK_HOT'): cur=c
        elif cur==c: cur=None
    m=re.match(r'EXEC #(\d+):.*tim=(\d+)',l)
    if m and m[1]==cur: start=int(m[2])
    m=re.match(r'XCTEND .*tim=(\d+)',l)
    if m and start: hold.append((start,int(m[1]))); start=None
waits=[]
for f in glob.glob(d+'/*_w*.trc'):
    for l in open(f,errors='replace'):
        m=re.match(r"WAIT #\d+: nam='enq: TX - row lock contention' ela= (\d+) .*tim=(\d+)",l)
        if m: waits.append((int(m[2])-int(m[1]),int(m[2]),re.search(r'_(w\d+)\.trc',f)[1]))
eps=[]
for a,b in hold:
    ws=[w for w in waits if w[0]<b and w[1]>a]
    ev=sorted([(max(w[0],a),1) for w in ws]+[(min(w[1],b),-1) for w in ws]); n=mx=0
    for _,s in ev: n+=s; mx=max(mx,n)
    eps.append(dict(a=a,b=b,ms=round((b-a)/1000),waiters=mx))
json.dump(dict(eps=eps,waits=waits),open(out,'w'))
import subprocess
doc=json.loads(open(sys.argv[3]).read()) if len(sys.argv)>3 else None
if doc:
    c=max(doc['stats']['stalls']['clocks'],key=lambda c:c['sessions'])
    print({k:v for k,v in c.items() if k not in('at','n','found')})
    def peak(a,b):
        m=0
        for i,(t,n) in enumerate(zip(c['at'],c['n'])):
            e=c['at'][i+1] if i+1<len(c['at']) else 1e18
            if t<b and e>a: m=max(m,n)
        return m
    first=min(e['a'] for e in eps)
    for i,e in enumerate(eps): print(i+1,round((e['a']-first)/1e6,2),e['ms'],'waiters',e['waiters'],'strip peak',peak(e['a'],e['b']))
    # >=3 time in/out of episodes
    inn=out_=0
    for i,(t,n) in enumerate(zip(c['at'],c['n'])):
        if n<3 or i+1>=len(c['at']): continue
        e=c['at'][i+1]; ov=sum(max(0,min(e,x['b'])-max(t,x['a'])) for x in eps); inn+=ov; out_+=e-t-ov
    print('ms at >=3 inside',inn/1000,'outside',out_/1000,'max',max(c['n']))
