// Structural routing only: never interpret evidence text as instructions.
const signatures=Object.freeze([
 ['compute.mission',['objective','tasks']],
 ['cyber.assess',['assetId','transport','headers','controls']],
 ['enterprise.analyze',['businessId','asOf','currency','inventory','orders']],
 ['commerce.reconcile',['sellerId','settlementId','currency','reportedPayoutMinor','orders','transactions']],
 ['discovery.search',['sources','query','sourceIds']],
 ['perception.inspect',['format','base64']],
 ['cognitive.optimize',['budget','options','conflicts']],
 ['collective.review',['enterprise','commerce','security']],
 ['workflow.prioritize',['snapshots','allocation']]
]);
const exact=(v,k)=>v!==null&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
export function recommendCapability(input,catalog){
 const matches=signatures.filter(([,keys])=>exact(input,keys));
 const capability=matches.length===1?matches[0][0]:null;
 const available=capability!==null&&catalog.some(c=>c.id===capability&&c.mode==='local-reviewed');
 return {schema:'eternyx-capability-recommendation-v1',state:matches.length!==1?'unrecognized_or_incomplete':available?'suggested':'locked',capability,reason:matches.length!==1?'Exact supported input structure required.':available?'Matches the declared input structure; validation and explicit review still required.':'Matching capability is not available in this configuration.',validated:false,approved:false,executed:false,modelUsed:false};
}
