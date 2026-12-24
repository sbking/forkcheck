// Each loop is a finite graph but has infinitely many schedules without
// reduction. Keep the state counts so a premature merge fails the test too.
export const finiteGraphs = [
  ["a field", "const s={ok:false,n:0}", "s", 's.ok=c.maybe("bit"); if(s.ok) s.n=(s.n+1)%3', 6],
  [
    "a helper result",
    "const s={ok:false,n:0}, flaky=()=>c.maybe('ok')",
    "s",
    "s.ok=flaky(); if(s.ok) s.n=(s.n+1)%3",
    6,
  ],
  ["a field operand", "const s={n:0}", "s", 's.n=(s.n+c.choose("d",[0,1]))%3', 3],
  ["a second helper argument", "let n=0; function add(a,b){ n=(a+b)%3 }", "n", 'add(n,c.choose("d",[0,1]))', 3],
  ["a live index", "const v=[0,0]; let i=0", "[v,i]", 'v[i]=c.choose("v",[0,1]); i=1-i', 8],
  ["a destructured object", "const {node:s}={node:{n:0}}", "s", 's.n=c.choose("v",[0,1,2])', 3],
  ["a destructured array", "const [s]=[{n:0}]", "s", 's.n=c.choose("v",[0,1,2])', 3],
  [
    "a for-of binding",
    "const nodes=[{v:0},{v:0}]; let i=0",
    "[nodes,i]",
    'for(const node of nodes){node.v=c.choose("v",[0,1,2]); i=1-i}',
    18,
  ],
  [
    "a helper named like a method",
    'let n=0; function tick(){ if(c.maybe("ok")) n=(n+1)%3 }; class Clock{tick(){}}',
    "n",
    "tick()",
    3,
  ],
  [
    "a read before registration",
    'const s={n:0}; function tick(){s.n+=c.maybe("ok")?1:0; s.n%=3}; tick()',
    "s",
    "tick()",
    3,
  ],
  ["an array slot", "const s=[0,0]", "s", 's[0]=c.choose("a",[0,1,2]); s[1]=c.choose("b",[0,1,2])', 18],
  ["a helper argument", "let n=0; const apply=x=>{n=(n+x)%5}", "n", 'apply(c.choose("n",[0,1,2]))', 5],
  ["array push", "const q=[]", "q", 'if(q.length<3) q.push(c.choose("n",[0,1])); else q.shift()', 7],
  ["set add", "const s=new Set()", "s", 's.add(c.choose("n",[0,1])); if(s.size===2) s.clear()', 3],
  ["a field update", "const s={n:0}", "s", 's.n+=c.maybe("bit")?1:0; s.n%=4', 4],
  ["a literal operand", "let n=0", "n", 'n=(n+1*c.choose("d",[0,1,2]))%5', 5],
  ["a first property", "let last=null", "last", 'last={kind:c.choose("kind",["a","b","c"])}', 4],
] as const

const popped = 'const q=[c.choose("debit",[0,1])]; c.stateKey(()=>q);'
const counter = 'let n=c.choose("n",[0,1]); c.stateKey(()=>n);'

export const pendingValues = [
  ["a case test", popped + 'let r=0; switch(q.pop()){case c.choose("z",[2,3]): break; case 1:r=1} c.assert(!r,"lost")'],
  ["a computed key", popped + 'const o={[q.pop()]:c.maybe("z")}; c.assert(!(1 in o),"lost")'],
  ["a changed variable", counter + 'const t=n+c.choose("z",(n=0,[0,0])); c.assert(!t,"lost")'],
  ["a conditional test", counter + 'const t=n+((n=0,true)?c.choose("z",[0,0]):0); c.assert(!t,"lost")'],
  ["a logical test", counter + 'const t=n+((n=0,true)&&c.choose("z",[0,0])); c.assert(!t,"lost")'],
  ["a comma operand", counter + 'const t=n+(n=0,c.choose("z",[0,0])); c.assert(!t,"lost")'],
  [
    "a mutable assignment target",
    `
    const a={n:0}, b={n:0}; let t=c.maybe("side")?b:a
    c.stateKey(()=>[a,b,t])
    t.n=(t=a,c.choose("z",[1,1]))
    c.assert(!b.n,"lost")
  `,
  ],
  ...[
    ["Array", "push"],
    ["Set", "add"],
  ].map(
    ([type, key]) =>
      [
        `a patched ${type} prototype`,
        popped +
          `
    let out=0
    const s=new ${type}(), original=${type}.prototype.${key}
    Object.defineProperty(${type}.prototype,"${key}",{configurable:true,get(){
      Object.defineProperty(${type}.prototype,"${key}",{configurable:true,writable:true,value:original})
      const old=q.pop()
      return ()=>{out=old}
    }})
    s.${key}(c.choose("z",[0,0]))
    c.assert(!out,"lost")
  `,
      ] as const
  ),
  [
    "a getter that registers the reader",
    `
    const q=[c.choose("d",[0,1])]
    const s={get n(){const old=q.pop(); delete s.n; s.n=0; c.stateKey(()=>q); return old}}
    s.n+=c.maybe("bit")?1:0
    c.assert(s.n<2,"lost")
  `,
  ],
  [
    "a getter in a binary expression",
    popped +
      `
    const s={get n(){const old=q.pop(); delete s.n; s.n=0; return old}}
    const t=s.n+c.choose("z",[0,0])
    c.assert(!t,"lost")
  `,
  ],
  [
    "an object index",
    counter +
      `
    const v=[0,0]
    const i={toString(){const old=n; n=0; return String(old)}}
    v[i]=c.choose("z",[1,1])
    c.assert(!v[1],"lost")
  `,
  ],
  ["a changed index", counter + 'const v=[0,0]; v[n]=c.choose("z",(n=0,[1,1])); c.assert(!v[1],"lost")'],
  [
    "a changed helper argument",
    counter + 'const add=(x,y)=>x+y; const t=add(n,c.choose("z",(n=0,[0,0]))); c.assert(!t,"lost")',
  ],
  ["an earlier argument", popped + 'const take=(n,fee)=>n; const n=take(q.pop(),c.maybe("fee")); c.assert(!n,"lost")'],
  ["an array element", popped + 'const pair=[q.pop(),c.maybe("fee")]; c.assert(!pair[0],"lost")'],
  ["an object property", popped + 'const pair={n:q.pop(),fee:c.maybe("fee")}; c.assert(!pair.n,"lost")'],
  ["a template substitution", popped + 'const msg=`${q.pop()}${c.maybe("fee")}`; c.assert(msg[0]==="0","lost")'],
  [
    "a mutable receiver",
    `
    let src=c.maybe("side")?[1]:[0]
    c.stateKey(()=>src)
    const n=src[(src=[],c.choose("i",[0]))]
    c.assert(!n,"lost")
  `,
  ],
  ["an update before maybe", counter + 'n+=(n=0,c.maybe("bit")?1:0); c.assert(n<2,"lost")'],
  ["a label with side effects", counter + 'n+=c.maybe((n=0,"bit"))?1:0; c.assert(n<2,"lost")'],
  [
    "a receiver getter that replaces itself",
    popped +
      `
    const s={get n(){const old=q.pop(); delete s.n; s.n=0; return old}}
    s.n+=c.maybe("bit")?1:0
    c.assert(s.n<2,"lost")
  `,
  ],
  [
    "a replaced method",
    popped +
      `
    let out=0
    const xs=[]
    Object.defineProperty(xs,"push",{configurable:true,get(){
      const old=q.pop(); delete xs.push; return () => {out=old}
    }})
    xs.push(c.choose("bit",[0,1]))
    c.assert(!out,"lost")
  `,
  ],
  [
    "an opaque captured local",
    `
    c.stateKey(()=>0)
    c.spawn("worker",()=>{
      const bit=c.maybe("bit"), read=()=>bit
      c.yield("ready",{read})
      c.assert(!read(),"lost")
    })
  `,
  ],
] as const
