// Each loop is a finite graph but has infinitely many schedules without
// reduction. Keep the state counts so a premature merge fails the test too.
export const finiteGraphs = [
  ["a field", "const s={ok:false,n:0}", "s", 's.ok=c.maybe("bit"); if(s.ok) s.n=(s.n+1)%3', 6],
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
