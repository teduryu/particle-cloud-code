(function(){const o=document.createElement("link").relList;if(o&&o.supports&&o.supports("modulepreload"))return;for(const n of document.querySelectorAll('link[rel="modulepreload"]'))e(n);new MutationObserver(n=>{for(const i of n)if(i.type==="childList")for(const a of i.addedNodes)a.tagName==="LINK"&&a.rel==="modulepreload"&&e(a)}).observe(document,{childList:!0,subtree:!0});function t(n){const i={};return n.integrity&&(i.integrity=n.integrity),n.referrerPolicy&&(i.referrerPolicy=n.referrerPolicy),n.crossOrigin==="use-credentials"?i.credentials="include":n.crossOrigin==="anonymous"?i.credentials="omit":i.credentials="same-origin",i}function e(n){if(n.ep)return;n.ep=!0;const i=t(n);fetch(n.href,i)}})();const ct=28,Xe=24,it=Xe/8,Ze=1,Ye=[0,2,4,7],je=[0,60,120,210],K=[{ring:0,rMin:0,rMax:.38,sectors:4},{ring:1,rMin:.38,rMax:.68,sectors:12},{ring:2,rMin:.68,rMax:.96,sectors:12}];function Ke(){const s=[];let o=0,t=0;for(const e of K){const n=2*Math.PI/e.sectors,i=e.ring===0?.22:.5*(e.rMin+e.rMax);for(let a=0;a<e.sectors;a++){const r=e.ring===Ze?Ye.indexOf(a):-1,c=r!==-1;s.push({id:o++,ring:e.ring,sector:a,rMin:e.rMin,rMax:e.rMax,rCenter:i,thetaCenter:a*n,thetaWidth:n,isPilot:c,dataBitIndex:c?-1:t++,pilotIndex:r})}}return s}const Kt=Ke(),Me=Kt.filter(s=>!s.isPilot),be=Kt.filter(s=>s.isPilot);function xt(s){const o=2*Math.PI,t=s%o;return t<0?t+o:t}function ve(s,o,t=0,e=.14){const n=Math.hypot(s,o),i=xt(Math.atan2(o,s)-t);let a=-1;for(let l=0;l<K.length;l++){const h=K[l],m=(h.rMax-h.rMin)*e,y=l===0?Math.max(.04,h.rMin+m):h.rMin+m;if(n>=y&&n<=h.rMax-m){a=l;break}}if(a===-1)return-1;const r=K[a],c=2*Math.PI/r.sectors,d=xt(i+c*.5),g=Math.floor(d/c)%r.sectors,p=d/c-Math.floor(d/c);if(p<e||p>1-e)return-1;let M=0;for(let l=0;l<a;l++)M+=K[l].sectors;return M+g}const dt=200,Jt=16.7,ut=[126/255,174/255,255/255],tt=[58/255,186/255,249/255],Wt=2.2,re=1/Math.tanh(Wt);function xe(s,o,t=dt,e=Jt,n=new Float32Array(ct)){const i=(o%t+t)%t/t,a=t*2,r=(o%a+a)%a/a,c=Math.tanh(Wt*Math.sin(2*Math.PI*r))*re;for(const g of be)n[g.id]=c;const d=Math.tanh(Wt*Math.sin(2*Math.PI*i))*re;for(const g of Me){const p=g.dataBitIndex,M=p>>3,l=7-(p&7),h=s[M]>>l&1;n[g.id]=h===1?d:-d}return n}function Je(s,o=1,t=0){const e=Math.max(0,Math.min(1,.5+.5*s*o)),n=1+s*t,i=Math.min(1,(tt[0]+(ut[0]-tt[0])*e)*n),a=Math.min(1,(tt[1]+(ut[1]-tt[1])*e)*n),r=Math.min(1,(tt[2]+(ut[2]-tt[2])*e)*n);return[i,a,r]}function Ee(s,o=0,t=s.length-o){let e=65535;const n=o+t;for(let i=o;i<n;i++){e^=s[i]<<8;for(let a=0;a<8;a++)e&32768?e=(e<<1^4129)&65535:e=e<<1&65535}return e}const J=new Uint8Array(512),St=new Uint8Array(256);(function(){let o=1;for(let t=0;t<255;t++)J[t]=o,St[o]=t,o<<=1,o&256&&(o^=285);for(let t=255;t<512;t++)J[t]=J[t-255]})();function z(s,o){return s===0||o===0?0:J[St[s]+St[o]]}function ce(s,o){if(o===0)throw new Error("GF(2^8) division by zero");return s===0?0:J[(St[s]+255-St[o])%255]}function Qe(s,o){const t=new Uint8Array(s.length+o.length-1);for(let e=0;e<s.length;e++)if(s[e]!==0)for(let n=0;n<o.length;n++)t[e+n]^=z(s[e],o[n]);return t}function to(s){let o=new Uint8Array([1]);for(let t=0;t<s;t++)o=Qe(o,new Uint8Array([1,J[t]]));return o}const ot=16,Qt=8,O=ot+Qt,le=to(Qt);function eo(s){if(s.length!==ot)throw new Error(`RS encoder expects ${ot} bytes, got ${s.length}`);const o=new Uint8Array(O);o.set(s,0);const t=new Uint8Array(O);t.set(s,0);for(let e=0;e<ot;e++){const n=t[e];if(n!==0)for(let i=1;i<le.length;i++)t[e+i]^=z(le[i],n)}return o.set(t.subarray(ot),ot),o}function oo(s){if(s.length!==O)return null;const o=O,t=Qt,e=new Uint8Array(t);let n=!1;for(let l=0;l<t;l++){const h=J[l];let m=0;for(let y=0;y<o;y++)m=z(m,h)^s[y];e[l]=m,m!==0&&(n=!0)}if(!n)return{data:s.slice(0,ot),errorsCorrected:0};let i=new Uint8Array(t+1),a=new Uint8Array(t+1);i[0]=1,a[0]=1;let r=0,c=1,d=1;for(let l=0;l<t;l++){let h=e[l];for(let m=1;m<=r;m++)h^=z(i[m],e[l-m]);if(h===0)c++;else{const m=i.slice(),y=ce(h,d);for(let u=0;u+c<=t;u++)a[u]!==0&&(i[u+c]^=z(y,a[u]));2*r<=l?(r=l+1-r,a=m,d=h,c=1):c++}}if(r===0||r>t/2)return null;const g=[];for(let l=0;l<o;l++){const h=J[(255-l)%255];let m=i[0],y=h;for(let u=1;u<=r;u++)i[u]!==0&&(m^=z(i[u],y)),y=z(y,h);m===0&&g.push(l)}if(g.length!==r)return null;const p=new Uint8Array(t);for(let l=0;l<t;l++){let h=0;for(let m=0;m<=Math.min(l,r);m++)h^=z(e[l-m],i[m]);p[l]=h}const M=s.slice();for(const l of g){const h=J[l],m=J[(255-l)%255];let y=0,u=1;for(let E=0;E<t;E++)p[E]!==0&&(y^=z(p[E],u)),u=z(u,m);let I=0;u=1;for(let E=1;E<=r;E+=2)i[E]!==0&&(I^=z(i[E],u)),u=z(u,z(m,m));if(I===0)return null;const k=ce(z(h,y),I),T=o-1-l;M[T]^=k}for(let l=0;l<t;l++){const h=J[l];let m=0;for(let y=0;y<o;y++)m=z(m,h)^M[y];if(m!==0)return null}return{data:M.slice(0,ot),errorsCorrected:r}}const $=O/it,Et=3,rt=11,we=255,de=we*rt,Se=0,Bt=1;async function so(s){if(typeof CompressionStream>"u")return null;try{const o=new CompressionStream("deflate-raw"),t=new Response(o.readable).arrayBuffer(),e=o.writable.getWriter();await e.write(new Uint8Array(s)),await e.close();const n=await t;return new Uint8Array(n)}catch{return null}}async function no(s){if(typeof DecompressionStream>"u")return null;try{const o=new DecompressionStream("deflate-raw"),t=new Response(o.readable).arrayBuffer(),e=o.writable.getWriter();await e.write(new Uint8Array(s)),await e.close();const n=await t;return new Uint8Array(n)}catch{return null}}async function ao(s,o=0,t=!0){const e=new TextEncoder().encode(s);let n=e,i=Se;if(t&&e.length>rt){const g=await so(e);g&&g.length<e.length&&(n=g,i=Bt)}if(n.length>de)throw new Error(`Encoded payload (${n.length}B) exceeds maximum ${de}B`);const a=Math.max(1,Math.ceil(n.length/rt)),r=[],c=[],d=o&3;for(let g=0;g<a;g++){const p=g*rt,M=Math.min(n.length,p+rt),l=M-p,h=new Uint8Array(ot);h[0]=(i&3)<<6|d<<4|l&15,h[1]=g,h[2]=a,h.set(n.subarray(p,M),Et);const m=Ee(h,0,Et+rt);h[14]=m>>8&255,h[15]=m&255;const y=eo(h);r.push(y);for(let u=0;u<$;u++)c.push(y.slice(u*it,(u+1)*it))}return{text:s,compressed:i===Bt,msgId:d,rawByteLength:e.length,encodedByteLength:n.length,totalBlocks:a,superframes:r,slots:c}}function Dt(s){if(s.length!==O)return null;const o=oo(s);if(!o)return null;const t=o.data,e=t[14]<<8|t[15],n=Ee(t,0,Et+rt);if(e!==n)return null;const i=t[0]>>6&3,a=t[0]>>4&3,r=t[0]&15,c=t[1],d=t[2];return i!==Se&&i!==Bt||d<1||d>we||c>=d||r>rt?null:{flags:i,msgId:a,chunkLen:r,blockIndex:c,totalBlocks:d,payload:t.slice(Et,Et+r),errorsCorrected:o.errorsCorrected}}function io(s){if(s.length!==O*8)return null;const o=new Uint8Array(O);for(let a=0;a<O*8;a++)s[a]>=0&&(o[a>>3]|=1<<7-(a&7));const t=Dt(o);if(t)return t;const e=[-1,-1,-1,-1],n=[1/0,1/0,1/0,1/0];for(let a=0;a<O*8;a++){const r=Math.abs(s[a]);if(r<n[3]){n[3]=r,e[3]=a;for(let c=3;c>0&&n[c]<n[c-1];c--){const d=n[c-1];n[c-1]=n[c],n[c]=d;const g=e[c-1];e[c-1]=e[c],e[c]=g}}}const i=new Uint8Array(O);for(let a=1;a<16;a++){i.set(o);for(let c=0;c<4;c++)if(a&1<<c&&e[c]>=0){const d=e[c];i[d>>3]^=1<<7-(d&7)}const r=Dt(i);if(r)return r}return null}class ro{slotRing=[];softRing=[];activeMsgId=null;activeFlags=null;totalBlocks=0;blocks=new Map;completedText=null;lastErrorsCorrected=0;reset(){this.slotRing=[],this.softRing=[],this.activeMsgId=null,this.activeFlags=null,this.totalBlocks=0,this.blocks.clear(),this.completedText=null,this.lastErrorsCorrected=0}async pushSlot(o){if(o.length!==it)return this.getStatus();if(this.slotRing.push(o.slice()),this.slotRing.length>$&&this.slotRing.shift(),this.slotRing.length===$){const t=new Uint8Array(O);for(let e=0;e<$;e++){for(let i=0;i<$;i++)t.set(this.slotRing[(i+e)%$],i*it);const n=Dt(t);if(n){await this.acceptBlock(n);break}}}return this.getStatus()}async pushSoftSlot(o){if(this.softRing.push(new Float32Array(o)),this.softRing.length>$&&this.softRing.shift(),this.softRing.length===$){const t=new Float32Array(O*8);for(let e=0;e<$;e++)t.set(this.softRing[e],e*24);await this.tryDecodeSoftWindow(t)}return this.getStatus()}async tryDecodeSoftWindow(o){if(o.length!==O*8)return!1;const t=new Float32Array(O*8);for(let e=0;e<$;e++){for(let i=0;i<$;i++){const a=(e+i)%$*24;t.set(o.subarray(a,a+24),i*24)}const n=io(t);if(n)return await this.acceptBlock(n),!0}return!1}async tryDecodeWindow(o){if(o.length!==O)return!1;const t=new Uint8Array(O);for(let e=0;e<$;e++){for(let i=0;i<$;i++){const a=(e+i)%$*it;t.set(o.subarray(a,a+it),i*it)}const n=Dt(t);if(n)return await this.acceptBlock(n),!0}return!1}async acceptBlock(o){if(this.lastErrorsCorrected=o.errorsCorrected,this.activeMsgId!==null&&(this.activeMsgId!==o.msgId||this.totalBlocks!==o.totalBlocks||this.activeFlags!==o.flags)&&(this.blocks.clear(),this.completedText=null),this.activeMsgId=o.msgId,this.activeFlags=o.flags,this.totalBlocks=o.totalBlocks,this.blocks.set(o.blockIndex,o.payload),this.blocks.size===this.totalBlocks&&this.completedText===null){let t=0;for(let a=0;a<this.totalBlocks;a++)t+=this.blocks.get(a).length;const e=new Uint8Array(t);let n=0;for(let a=0;a<this.totalBlocks;a++){const r=this.blocks.get(a);e.set(r,n),n+=r.length}let i=e;this.activeFlags===Bt&&(i=await no(e)),i&&(this.completedText=new TextDecoder().decode(i))}}getStatus(){const o=new Array(this.totalBlocks).fill(!1);for(const t of this.blocks.keys())t<this.totalBlocks&&(o[t]=!0);return{msgId:this.activeMsgId,receivedCount:this.blocks.size,totalBlocks:this.totalBlocks,receivedMask:o,complete:this.completedText!==null,text:this.completedText,lastErrorsCorrected:this.lastErrorsCorrected}}}const _=128,f=72;function co(){const s=new Float32Array(f);for(const n of je){const i=Math.round(n/360*f)%f;for(let a=-2;a<=2;a++){const r=(i+a+f)%f,c=a===0?1:Math.abs(a)===1?.75:.35;s[r]+=c}}let o=0;for(let n=0;n<f;n++)o+=s[n];o/=f;let t=0;for(let n=0;n<f;n++)s[n]-=o,t+=s[n]*s[n];const e=1/Math.sqrt(t);for(let n=0;n<f;n++)s[n]*=e;return s}const lo=co();function mo(s,o=_){let t=0,e=0,n=0,i=0,a=0,r=0;for(let P=0;P<o;P+=2){const B=P*o*4;for(let x=0;x<o;x+=2){const D=B+x*4,w=s[D],N=s[D+1],A=s[D+2],Z=w>N?w>A?w:A:N>A?N:A,Y=w<N?w<A?w:A:N<A?N:A;if(.2126*w+.7152*N+.0722*A>245&&Z-Y<22)continue;const q=Math.max(A-w,.65*A+.35*N-w)-10;if(q<=6)continue;const F=q<20?q:20;t+=F,e+=F*x,n+=F*P,i+=F*x*x,a+=F*P*P,r+=F*x*P}}if(t<900)return{valid:!1,cx:o*.5,cy:o*.5,a:o*.4,b:o*.4,phi:0,aspectRatio:1,tiltWarning:!1,inkStrength:0};const c=e/t,d=n/t,g=Math.max(1,i/t-c*c),p=Math.max(1,a/t-d*d),M=r/t-c*d,l=g+p,h=g-p,m=Math.sqrt(h*h+4*M*M),y=Math.max(1,.5*(l+m)),u=Math.max(1,.5*(l-m)),I=2.02,k=Math.min(o*.49,I*Math.sqrt(y)),T=Math.min(o*.49,I*Math.sqrt(u)),E=.5*Math.atan2(2*M,g-p),C=T/Math.max(1,k);return{valid:k>=o*.16&&T>=o*.12,cx:c,cy:d,a:k,b:T,phi:E,aspectRatio:C,tiltWarning:C<.78,inkStrength:t/(o*o/4)}}function fo(s,o,t){const e=[new Float32Array(f),new Float32Array(f),new Float32Array(f)],n=[new Float32Array(f),new Float32Array(f),new Float32Array(f)],i=Math.cos(t.phi),a=Math.sin(t.phi),r=1/Math.max(1,t.a),c=1/Math.max(1,t.b),d=i*i*r+a*a*c,g=i*a*(r-c),p=a*a*r+i*i*c,M=Math.ceil(Math.max(t.a,t.b))+1,l=Math.max(0,Math.floor(t.cx-M)),h=Math.min(o-1,Math.ceil(t.cx+M)),m=Math.max(0,Math.floor(t.cy-M)),y=Math.min(o-1,Math.ceil(t.cy+M)),u=Math.max(.06,K[0].rMin+.03),I=K[0].rMax-.03,k=K[1].rMin+.03,T=K[1].rMax-.03,E=K[2].rMin+.03,C=K[2].rMax-.03,P=f/(2*Math.PI);for(let B=m;B<=y;B++){const x=B-t.cy,D=B*o*4;for(let w=l;w<=h;w++){const N=w-t.cx,A=d*N+g*x,Z=g*N+p*x,Y=A*A+Z*Z;if(Y<u*u||Y>C*C)continue;const H=D+w*4,q=s[H],F=s[H+1],j=s[H+2];if(q>246&&F>246&&j>246)continue;const L=Math.sqrt(Y);let G=-1;if(L>=u&&L<=I?G=0:L>=k&&L<=T?G=1:L>=E&&L<=C&&(G=2),G===-1)continue;let mt=Math.atan2(Z,A);mt<0&&(mt+=2*Math.PI);const ft=Math.floor(mt*P)%f,nt=Math.max(48,q+F+j),U=(.55*q+.45*j-F)/nt;e[G][ft]+=U,n[G][ft]+=1}}for(let B=0;B<3;B++){const x=e[B],D=n[B];for(let w=0;w<f;w++)D[w]>0&&(x[w]/=D[w])}return e}function ho(s,o){const t=new Float32Array(ct),e=new Float32Array(ct);for(let n=0;n<3;n++){const i=K[n],a=.5*(i.rMin+i.rMax),r=s[n];for(let c=0;c<f;c++){const d=c/f*2*Math.PI,g=a*Math.cos(d),p=a*Math.sin(d),M=ve(g,p,o,.14);M>=0&&(t[M]+=r[c],e[M]+=1)}}for(let n=0;n<ct;n++)e[n]>0&&(t[n]/=e[n]);return t}class uo{slotDurationMs;buffer=[];assembler=new ro;rotationPowerEma=new Float32Array(f);pllHistory=[];prevPllReIm=0;prevZoneDiffs=new Float32Array(ct);lastSlotFireMs=-1e9;softSlotRing=[];lockedThetaRad=0;pilotLocked=!1;constructor(o=dt){this.slotDurationMs=o}reset(){this.buffer.length=0,this.assembler.reset(),this.rotationPowerEma.fill(0),this.pllHistory.length=0,this.prevPllReIm=0,this.prevZoneDiffs=new Float32Array(ct),this.lastSlotFireMs=-1e9,this.softSlotRing.length=0,this.lockedThetaRad=0,this.pilotLocked=!1}async processFrame(o,t,e=_){const n=mo(o,e),i=new Float32Array(ct),a=new Float32Array(f);if(!n.valid)return{ellipse:n,rotationDeg:xt(this.lockedThetaRad)*180/Math.PI,pilotSnr:0,pilotLocked:!1,slotFired:!1,assembler:this.assembler.getStatus(),zoneDiffs:i,pilotRingDiff:a};const r=fo(o,e,n);this.buffer.push({timeMs:t,ringSignals:r});const c=this.slotDurationMs*2.25;for(;this.buffer.length>0&&t-this.buffer[0].timeMs>c;)this.buffer.shift();const d=this.slotDurationMs,g=d*.5,p=Math.min(8,g*.08),M=new Float32Array(f),l=new Float32Array(f),h=new Float32Array(f),m=new Float32Array(f);let y=0,u=0,I=0,k=0;const T=[new Float32Array(f),new Float32Array(f),new Float32Array(f)],E=[new Float32Array(f),new Float32Array(f),new Float32Array(f)];for(const b of this.buffer){const S=t-b.timeMs;if(S<0||S>2*d)continue;const R=b.ringSignals[1];if(S<g-p){for(let v=0;v<f;v++)M[v]+=R[v];for(let v=0;v<3;v++){const W=E[v],pt=b.ringSignals[v];for(let V=0;V<f;V++)W[V]+=pt[V]}y++}else if(S>g+p&&S<d-p){for(let v=0;v<f;v++)l[v]+=R[v];for(let v=0;v<3;v++){const W=T[v],pt=b.ringSignals[v];for(let V=0;V<f;V++)W[V]+=pt[V]}u++}else if(S>d+p&&S<1.5*d-p){for(let v=0;v<f;v++)h[v]+=R[v];I++}else if(S>1.5*d+p&&S<=2*d-p*.5){for(let v=0;v<f;v++)m[v]+=R[v];k++}}if(y===0||u===0||I===0||k===0)return{ellipse:n,rotationDeg:xt(this.lockedThetaRad)*180/Math.PI,pilotSnr:0,pilotLocked:this.pilotLocked,slotFired:!1,assembler:this.assembler.getStatus(),zoneDiffs:i,pilotRingDiff:a};const C=new Float32Array(f);for(let b=0;b<f;b++){const S=.5*(M[b]/y+l[b]/u),R=.5*(h[b]/I+m[b]/k);C[b]=R-S}let P=0;const B=new Float32Array(f);for(let b=0;b<f;b++){let S=0;for(let R=0;R<f;R++)S+=C[(R+b)%f]*lo[R];B[b]=S,P+=S*S,this.rotationPowerEma[b]=.85*this.rotationPowerEma[b]+.15*(S*S)}let x=0,D=-1;for(let b=0;b<f;b++)this.rotationPowerEma[b]>D&&(D=this.rotationPowerEma[b],x=b);const w=Math.abs(B[x]),N=Math.sqrt(P/f)+1e-6,A=w/N,Z=this.rotationPowerEma[(x-1+f)%f],Y=this.rotationPowerEma[x],H=this.rotationPowerEma[(x+1)%f],q=Z-2*Y+H,F=Math.abs(q)>1e-12?Math.max(-.5,Math.min(.5,.5*(Z-H)/q)):0,j=(x+F+f)%f/f*2*Math.PI,L=[new Float32Array(f),new Float32Array(f),new Float32Array(f)];for(let b=0;b<3;b++){const S=L[b],R=T[b],v=E[b];for(let W=0;W<f;W++)S[W]=R[W]/u-v[W]/y}const G=ho(L,j),mt=B[x];this.pllHistory.push({timeMs:t,dot:mt});const ft=d*2;for(;this.pllHistory.length>0&&t-this.pllHistory[0].timeMs>ft;)this.pllHistory.shift();let nt=0,U=0;const _t=Math.PI/d;for(const b of this.pllHistory){const S=b.timeMs-t,R=_t*S;nt+=b.dot*Math.cos(R),U-=b.dot*Math.sin(R)}const se=Math.max(1,this.pllHistory.length);nt/=se,U/=se;const We=Math.hypot(nt,U),Ut=nt*U;let ne=!1;const $e=.008,ze=d*.72;if(this.pllHistory.length>=6&&We>$e&&this.prevPllReIm<=0&&Ut>0&&t-this.lastSlotFireMs>=ze){this.lockedThetaRad=j,this.pilotLocked=!0,this.lastSlotFireMs=t,ne=!0;const b=Ut-this.prevPllReIm,S=b>1e-12?Math.max(0,Math.min(1,-this.prevPllReIm/b)):.5,R=new Float32Array(24);for(const W of Me)R[W.dataBitIndex]=(1-S)*this.prevZoneDiffs[W.id]+S*G[W.id];this.softSlotRing.push(R),this.softSlotRing.length>96&&this.softSlotRing.shift();const v=await this.assembler.pushSoftSlot(R);if(!v.complete&&this.softSlotRing.length>=16){const W=this.softSlotRing.length,pt=v.totalBlocks>0?[v.totalBlocks*8]:[8,16,24];for(const V of pt)if(V>=8&&W>=V+8){const ae=new Float32Array(192);for(let At=0;At<8;At++){let ie=0;for(let Ot=W-8+At;Ot>=0&&ie<4;Ot-=V){const He=this.softSlotRing[Ot],Ve=At*24;for(let It=0;It<24;It++)ae[Ve+It]+=He[It];ie++}}if(await this.assembler.tryDecodeSoftWindow(ae))break}}}return this.prevPllReIm=Ut,this.prevZoneDiffs=G,{ellipse:n,rotationDeg:xt(this.pilotLocked?this.lockedThetaRad:j)*180/Math.PI,pilotSnr:Math.max(0,A),pilotLocked:this.pilotLocked,slotFired:ne,assembler:this.assembler.getStatus(),zoneDiffs:G,pilotRingDiff:C}}}const Ae=26e3,Ie=400,$t=55,go=Ie*$t,Tt=Ae+go,po=`#version 300 es
precision highp float;

// Per-particle attributes (NO zoneId binding — 100% free 3D fluid motion!)
in vec3 aHomePos;   // 3D base coordinate inside/around unit sphere
in vec4 aLife;      // x: phaseOffset (0..1), y: cycleSec (6.5..11.0), z: flowScale, w: streamLagSec
in vec4 aStyle;     // x: baseSize (0.75..2.2), y: opticalWeight, z: glintSeed (-1..1), w: isFilament (0 or 1)

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uReducedMotion;
uniform float uZoneMod[28];

out float vModT;
out float vDensity;
out float vGlint;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;

// Smooth, non-periodic, incommensurate 3D fluid curl velocity field (ZERO circular symmetry!)
vec3 fluidVelocity(vec3 p, float t) {
  vec3 q1 = p * 2.17 + vec3(t * 0.14, -t * 0.11, t * 0.09);
  vec3 q2 = p.yzx * 3.53 + vec3(-t * 0.12, t * 0.16, -t * 0.08);

  vec3 v1 = vec3(
    sin(q1.y * 1.07 + 0.4) * cos(q1.z * 0.93 - 0.8) - cos(q1.z * 1.13) * sin(q1.x * 0.89),
    sin(q1.z * 1.03 - 1.1) * cos(q1.x * 0.97 + 0.5) - cos(q1.x * 1.19) * sin(q1.y * 0.91),
    sin(q1.x * 0.95 + 1.7) * cos(q1.y * 1.09 - 0.3) - cos(q1.y * 1.11) * sin(q1.z * 0.96)
  );
  vec3 v2 = vec3(
    cos(q2.y + 1.3) * sin(q2.z - 0.7),
    cos(q2.z + 2.1) * sin(q2.x + 0.5),
    cos(q2.x - 1.7) * sin(q2.y + 1.1)
  );

  // Gently wandering global 3D oceanic drift (slowly shifting axis, never a fixed spin!)
  vec3 axis = normalize(vec3(
    0.31 + 0.22 * sin(t * 0.055),
    0.79 + 0.15 * cos(t * 0.041),
    0.52 + 0.19 * sin(t * 0.049 + 1.4)
  ));
  vec3 current = cross(axis, p) * 0.14;

  return (v1 * 0.125 + v2 * 0.056 + current) * 0.44;
}

// Smooth bilinearly blended lookup on a single ring (zero sharp sector edges!)
float sampleRingSmooth(int ringOffset, int sectorCount, float theta) {
  float fCount = float(sectorCount);
  float stepAng = TWO_PI / fCount;
  float sCont = mod(theta, TWO_PI) / stepAng;
  int s0 = int(floor(sCont)) % sectorCount;
  int s1 = (s0 + 1) % sectorCount;
  float frac = fract(sCont);
  float w = smoothstep(0.28, 0.72, frac);
  float m0 = uZoneMod[ringOffset + s0];
  float m1 = uZoneMod[ringOffset + s1];
  return mix(m0, m1, w);
}

// Continuous C1-smooth spatial modulation field M(u, v) over canonical disk (r <= 1.0)
float sampleModField(vec2 uv) {
  float r = length(uv);
  if (r > 1.04) return 0.0;
  float theta = atan(uv.y, uv.x);
  if (theta < 0.0) theta += TWO_PI;

  float m0 = sampleRingSmooth(0, 4, theta);
  float m1 = sampleRingSmooth(4, 12, theta);
  float m2 = sampleRingSmooth(16, 12, theta);

  float b01 = smoothstep(0.34, 0.42, r);
  float b12 = smoothstep(0.64, 0.72, r);
  float m = mix(mix(m0, m1, b01), m2, b12);

  float coreFade = smoothstep(0.02, 0.08, r);
  float outerFade = 1.0 - smoothstep(0.92, 1.02, r);
  return m * coreFade * outerFade;
}

void main() {
  float motionScale = uReducedMotion > 0.5 ? 0.0 : 1.0;

  float phaseOffset = aLife.x;
  float cycleSec = aLife.y;
  float flowMul = aLife.z;
  float streamLag = aLife.w;

  // Filaments share a stream clock with tiny per-particle lag so they form silky curving sand ribbons
  float effTime = max(0.0, uTime - streamLag * 0.45);
  float age = fract(effTime / cycleSec + phaseOffset);
  float lifeAlpha = motionScale > 0.5 ? sin(age * PI) : 1.0;
  float dt = ((age - 0.5) * cycleSec - streamLag * 0.55) * motionScale * flowMul;

  // 2-step RK2 midpoint advection along 3D fluid curl field
  vec3 p = aHomePos;
  if (motionScale > 0.5) {
    float h = dt * 0.5;
    vec3 k1 = fluidVelocity(p, uTime);
    vec3 k2 = fluidVelocity(p + k1 * (h * 0.5), uTime);
    p += k2 * h;
    vec3 k3 = fluidVelocity(p, uTime);
    vec3 k4 = fluidVelocity(p + k3 * (h * 0.5), uTime);
    p += k4 * h;

    // Soft spherical containment keeps the silhouette organically round without hard clipping
    float r3 = length(p);
    float r0 = length(aHomePos);
    if (r3 > 0.001) {
      float targetR = mix(r3, r0, 0.48);
      p *= (targetR / r3);
    }
  }

  // Subtle 3D spherical perspective projection (calibrated to fitOrbEllipse scale=2.02)
  float persp = 1.0 / (3.2 - p.z * 0.42);
  vec2 canonicalUv = p.xy * (3.40 * persp);

  // Negate Y so WebGL clip space (+Y up) matches Canvas 2D / camera (+Y down, clockwise theta)
  vec2 clipPos = vec2(canonicalUv.x, -canonicalUv.y) * 0.70;
  gl_Position = vec4(clipPos, 0.0, 1.0);

  // Evaluate C1-smooth spatial modulation field at the particle's CURRENT 2D position
  float modVal = sampleModField(canonicalUv);
  vModT = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);

  float frontness = clamp(p.z * 0.5 + 0.5, 0.0, 1.0);
  float depthFactor = 0.68 + 0.32 * frontness;
  // Calibrated per-grain optical thickness:
  // 1 grain ~ 0.14..0.22 (airy pale blue), 3+ overlapping grains ~ 0.50..0.95 (deep cobalt blue)
  vDensity = clamp(aStyle.y * depthFactor * lifeAlpha * 0.44, 0.0, 0.56);

  // Crystalline ice-white sparkle on select front-facing grains
  float glintRaw = aStyle.z;
  vGlint = glintRaw > 0.66 ? ((glintRaw - 0.66) / 0.34) * (0.55 + 0.45 * frontness) : 0.0;

  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * (0.82 + 0.34 * frontness);
  gl_PointSize = max(1.0, sizePx);
}
`,yo=`#version 300 es
precision highp float;

in float vModT;
in float vDensity;
in float vGlint;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float dist2 = dot(d, d);
  if (dist2 > 0.25) discard;

  // Crisp powdery crystalline sand grain profile
  float falloff = smoothstep(0.25, 0.05, dist2);
  float dens = vDensity * falloff;

  // Additive optical thickness accumulation in RGBA8:
  // R = State+1 density, G = State-1 density, B = crystalline glint energy, A = total thickness D
  fragColor = vec4(dens * vModT, dens * (1.0 - vModT), dens * vGlint, dens);
}
`,Mo=`#version 300 es
precision highp float;

out vec2 vUv;

void main() {
  // Fullscreen triangle (no VBO needed)
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`,bo=`#version 300 es
precision highp float;

in vec2 vUv;
uniform sampler2D uAccumTex;
uniform float uIsDark;
uniform float uLumAssist;
out vec4 fragColor;

// Sparse/mid iso-luminant Apple Sky-Blue pair (#7EAEFF <-> #3ABAF9, ΔY = 0.0002)
const vec3 MID_BLUE_1  = vec3(${ut[0].toFixed(4)}, ${ut[1].toFixed(4)}, ${ut[2].toFixed(4)});
const vec3 MID_BLUE_2  = vec3(${tt[0].toFixed(4)}, ${tt[1].toFixed(4)}, ${tt[2].toFixed(4)});

// Deep stacked iso-luminant Apple Cobalt/Azure pair (#4276FF <-> #067DF4, ΔY = 0.0009, peak Δopp = +0.107!)
const vec3 DEEP_BLUE_1 = vec3(0.2588, 0.4627, 1.0000);
const vec3 DEEP_BLUE_2 = vec3(0.0235, 0.4902, 0.9569);

void main() {
  vec4 acc = texture(uAccumTex, vUv);
  float D = acc.a;

  if (D < 0.002) {
    fragColor = uIsDark > 0.5 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(1.0, 1.0, 1.0, 1.0);
    return;
  }

  // Exact density-weighted carrier modulation t in [0, 1] (zero distortion from overlap!)
  float wSum = acc.r + acc.g;
  float t = wSum > 0.0001 ? clamp(acc.r / wSum, 0.0, 1.0) : 0.5;
  float modSigned = t * 2.0 - 1.0;
  float glint = clamp(acc.b / max(D, 0.001), 0.0, 1.0);

  // Beer-Lambert optical coverage & sand-stacking richness curve
  float cov = 1.0 - exp(-4.85 * D);
  float rich = smoothstep(0.10, 0.56, D);

  vec3 col;
  if (uIsDark > 0.5) {
    // Dark mode (#000000): sparse grains glow deep sapphire -> dense overlaps glow luminous sky-blue
    vec3 deepCol = mix(DEEP_BLUE_2, DEEP_BLUE_1, t);
    vec3 midCol  = mix(MID_BLUE_2, MID_BLUE_1, t);
    vec3 sandCol = mix(deepCol, midCol, 0.25 + 0.75 * rich);
    // Delicate crystalline ice-blue glints on sparse/mid highlights without washing out chroma
    sandCol = mix(sandCol, vec3(0.76, 0.92, 1.0), glint * 0.26 * (1.0 - 0.5 * rich));
    sandCol = min(vec3(1.0), sandCol * (1.0 + modSigned * uLumAssist));
    col = sandCol * cov;
  } else {
    // Light mode (#FFFFFF): Beer-Lambert translucent blue sand stacking!
    // 1 grain = airy pale sky-blue; 2-3 grains = vivid sky-blue; dense overlap = rich deep cobalt-blue
    vec3 midCol  = mix(MID_BLUE_2, MID_BLUE_1, t);
    vec3 deepCol = mix(DEEP_BLUE_2, DEEP_BLUE_1, t);
    vec3 sandCol = mix(midCol, deepCol, rich);
    // Subtle crystalline ice sparkle on light-catching sparse/mid grains
    sandCol = mix(sandCol, vec3(0.84, 0.94, 1.0), glint * 0.20 * (1.0 - 0.65 * rich));
    sandCol = min(vec3(1.0), sandCol * (1.0 + modSigned * uLumAssist));
    col = mix(vec3(1.0), sandCol, cov);
  }

  fragColor = vec4(col, 1.0);
}
`;function me(s,o,t){const e=s.createShader(o);if(!e)throw new Error("Failed to create WebGL shader");if(s.shaderSource(e,t),s.compileShader(e),!s.getShaderParameter(e,s.COMPILE_STATUS)){const n=s.getShaderInfoLog(e);throw s.deleteShader(e),new Error(`Shader compile error: ${n}`)}return e}function fe(s,o,t){const e=me(s,s.VERTEX_SHADER,o),n=me(s,s.FRAGMENT_SHADER,t),i=s.createProgram();if(!i)throw new Error("Failed to create WebGL program");if(s.attachShader(i,e),s.attachShader(i,n),s.linkProgram(i),!s.getProgramParameter(i,s.LINK_STATUS))throw new Error(`Program link error: ${s.getProgramInfoLog(i)}`);return i}function vo(s){let o=s>>>0;return()=>{o=o+1831565813>>>0;let t=Math.imul(o^o>>>15,1|o);return t=t+Math.imul(t^t>>>7,61|t)^t,((t^t>>>14)>>>0)/4294967296}}class xo{canvas;gl;accumProgram;compositeProgram;vao;quadVao;fbo;fboTex;fboWidth=0;fboHeight=0;accumUniforms;compositeUniforms;message=null;options;zoneMod=new Float32Array(ct);rafId=null;startTimeMs=0;constructor(o,t={}){this.canvas=o;const e=o.getContext("webgl2",{alpha:!0,antialias:!0,premultipliedAlpha:!0,preserveDrawingBuffer:!0});if(!e)throw new Error("WebGL2 is not supported in this browser.");this.gl=e,this.options={theme:t.theme??"light",chromaDepth:t.chromaDepth??1,lumAssist:t.lumAssist??0,slotDurationMs:t.slotDurationMs??dt,reducedMotion:t.reducedMotion??!1},this.accumProgram=fe(e,po,yo),this.compositeProgram=fe(e,Mo,bo),this.accumUniforms={uTime:e.getUniformLocation(this.accumProgram,"uTime"),uDpr:e.getUniformLocation(this.accumProgram,"uDpr"),uCanvasSize:e.getUniformLocation(this.accumProgram,"uCanvasSize"),uChromaDepth:e.getUniformLocation(this.accumProgram,"uChromaDepth"),uReducedMotion:e.getUniformLocation(this.accumProgram,"uReducedMotion"),uZoneMod:e.getUniformLocation(this.accumProgram,"uZoneMod")},this.compositeUniforms={uAccumTex:e.getUniformLocation(this.compositeProgram,"uAccumTex"),uIsDark:e.getUniformLocation(this.compositeProgram,"uIsDark"),uLumAssist:e.getUniformLocation(this.compositeProgram,"uLumAssist")};const n=e.createFramebuffer(),i=e.createTexture(),a=e.createVertexArray();if(!n||!i||!a)throw new Error("Failed to initialize optical accumulation FBO");this.fbo=n,this.fboTex=i,this.quadVao=a,this.vao=this.createGeometry(),this.resize()}allocateFbo(o,t){const e=this.gl;this.fboWidth===o&&this.fboHeight===t||(this.fboWidth=o,this.fboHeight=t,e.bindTexture(e.TEXTURE_2D,this.fboTex),e.texImage2D(e.TEXTURE_2D,0,e.RGBA8,o,t,0,e.RGBA,e.UNSIGNED_BYTE,null),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_S,e.CLAMP_TO_EDGE),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,e.CLAMP_TO_EDGE),e.bindFramebuffer(e.FRAMEBUFFER,this.fbo),e.framebufferTexture2D(e.FRAMEBUFFER,e.COLOR_ATTACHMENT0,e.TEXTURE_2D,this.fboTex,0),e.bindFramebuffer(e.FRAMEBUFFER,null),e.bindTexture(e.TEXTURE_2D,null))}createGeometry(){const o=this.gl,t=vo(20270102),e=new Float32Array(Tt*3),n=new Float32Array(Tt*4),i=new Float32Array(Tt*4);let a=0;for(let d=0;d<Ae;d++){const g=t(),p=2*t()-1,M=Math.sqrt(Math.max(0,1-p*p)),l=t()*2*Math.PI;let h,m,y;if(g<.78){h=Math.pow(t(),.42)*.96;const u=t()<.11;y=u?1.7+t()*.55:1.05+t()*1,m=u?.95:.52+t()*.36}else{const u=Math.pow(t(),1.55);h=.88+u*.4,y=.85+t()*.85,m=(1-u*.85)*(.2+t()*.36)}e[a*3+0]=h*M*Math.cos(l),e[a*3+1]=h*M*Math.sin(l),e[a*3+2]=h*p,n[a*4+0]=t(),n[a*4+1]=6.5+t()*4.5,n[a*4+2]=.75+t()*.5,n[a*4+3]=0,i[a*4+0]=y,i[a*4+1]=m,i[a*4+2]=(t()-.35)*1.6,i[a*4+3]=0,a++}for(let d=0;d<Ie;d++){const g=2*t()-1,p=Math.sqrt(Math.max(0,1-g*g)),M=t()*2*Math.PI,l=.18+Math.pow(t(),.54)*.79,h=l*p*Math.cos(M),m=l*p*Math.sin(M),y=l*g,u=t(),I=7.4+t()*4.2,k=.85+t()*.38;for(let T=0;T<$t;T++){const E=T/($t-1),C=Math.sin(E*Math.PI),P=.026+.032*(1-C);e[a*3+0]=h+(t()-.5)*P*2,e[a*3+1]=m+(t()-.5)*P*2,e[a*3+2]=y+(t()-.5)*P*2,n[a*4+0]=u,n[a*4+1]=I,n[a*4+2]=k,n[a*4+3]=(E-.5)*2.1,i[a*4+0]=1.1+t()*1.05,i[a*4+1]=(.58+.52*C)*(.8+t()*.32),i[a*4+2]=(t()-.42)*1.4,i[a*4+3]=1,a++}}const r=o.createVertexArray();if(!r)throw new Error("Failed to create VAO");o.bindVertexArray(r);const c=(d,g,p)=>{const M=o.getAttribLocation(this.accumProgram,d);if(M<0)return;const l=o.createBuffer();o.bindBuffer(o.ARRAY_BUFFER,l),o.bufferData(o.ARRAY_BUFFER,g,o.STATIC_DRAW),o.enableVertexAttribArray(M),o.vertexAttribPointer(M,p,o.FLOAT,!1,0,0)};return c("aHomePos",e,3),c("aLife",n,4),c("aStyle",i,4),o.bindVertexArray(null),r}resize(){const o=Math.min(2,window.devicePixelRatio||1),t=this.canvas.getBoundingClientRect(),e=Math.max(160,Math.round(t.width||340)),n=Math.round(e*o);(this.canvas.width!==n||this.canvas.height!==n)&&(this.canvas.width=n,this.canvas.height=n),this.allocateFbo(n,n),this.gl.viewport(0,0,n,n)}setMessage(o){this.message=o}setOptions(o){this.options={...this.options,...o}}getCurrentSlotInfo(o){if(!this.message||this.message.slots.length===0)return{slotIndex:0,blockIndex:0,totalBlocks:0};const t=Math.floor(o/this.options.slotDurationMs)%this.message.slots.length,e=Math.floor(t/8);return{slotIndex:t,blockIndex:e,totalBlocks:this.message.totalBlocks}}renderAt(o){const t=this.gl;if(this.message&&this.message.slots.length>0){const a=this.options.slotDurationMs,r=Math.floor(o/a)%this.message.slots.length;xe(this.message.slots[r],o,a,Jt,this.zoneMod)}else this.zoneMod.fill(0);const e=this.options.theme==="dark",n=Math.min(2,window.devicePixelRatio||1),i=this.canvas.width/n;t.bindFramebuffer(t.FRAMEBUFFER,this.fbo),t.viewport(0,0,this.fboWidth,this.fboHeight),t.clearColor(0,0,0,0),t.clear(t.COLOR_BUFFER_BIT),t.enable(t.BLEND),t.blendFunc(t.ONE,t.ONE),t.useProgram(this.accumProgram),t.bindVertexArray(this.vao),t.uniform1f(this.accumUniforms.uTime,(o-this.startTimeMs)*.001),t.uniform1f(this.accumUniforms.uDpr,n),t.uniform1f(this.accumUniforms.uCanvasSize,i),t.uniform1f(this.accumUniforms.uChromaDepth,this.options.chromaDepth),t.uniform1f(this.accumUniforms.uReducedMotion,this.options.reducedMotion?1:0),t.uniform1fv(this.accumUniforms.uZoneMod,this.zoneMod),t.drawArrays(t.POINTS,0,Tt),t.bindFramebuffer(t.FRAMEBUFFER,null),t.viewport(0,0,this.canvas.width,this.canvas.height),t.disable(t.BLEND),t.useProgram(this.compositeProgram),t.bindVertexArray(this.quadVao),t.activeTexture(t.TEXTURE0),t.bindTexture(t.TEXTURE_2D,this.fboTex),t.uniform1i(this.compositeUniforms.uAccumTex,0),t.uniform1f(this.compositeUniforms.uIsDark,e?1:0),t.uniform1f(this.compositeUniforms.uLumAssist,this.options.lumAssist),t.drawArrays(t.TRIANGLES,0,3),t.bindTexture(t.TEXTURE_2D,null),t.bindVertexArray(null)}start(o){if(this.rafId!==null)return;this.startTimeMs=performance.now();const t=e=>{this.resize(),this.renderAt(e),o&&o(e),this.rafId=requestAnimationFrame(t)};this.rafId=requestAnimationFrame(t)}stop(){this.rafId!==null&&(cancelAnimationFrame(this.rafId),this.rafId=null)}}const Eo={rotationDeg:0,tiltDeg:0,tiltAxisDeg:25,tremorPx:2,noiseSigma:6,nightShift:0,glareIntensity:0,chromaDepth:1,lumAssist:0,theme:"light",slotDurationMs:dt};function wo(s){const o=Math.max(1e-6,s()),t=s();return Math.sqrt(-2*Math.log(o))*Math.cos(2*Math.PI*t)}function So(s,o,t={},e=Math.random){const n={...Eo,...t},i=_,a=new Uint8ClampedArray(i*i*4),r=Math.floor(o/n.slotDurationMs)%s.slots.length,c=xe(s.slots[r],o,n.slotDurationMs,Jt),d=Math.sin(o*.0045)*n.tremorPx+(e()-.5)*n.tremorPx*.35,g=Math.cos(o*.0038)*n.tremorPx+(e()-.5)*n.tremorPx*.35,p=i*.5+d,M=i*.5+g,l=i*.39,h=l,m=l*Math.cos(n.tiltDeg*Math.PI/180),y=n.tiltAxisDeg*Math.PI/180,u=Math.cos(y),I=Math.sin(y),k=n.rotationDeg*Math.PI/180,T=n.theme==="dark"?12:252,E=n.theme==="dark"?15:252,C=n.theme==="dark"?22:252,P=p+l*.35,B=M-l*.3;for(let x=0;x<i;x++)for(let D=0;D<i;D++){const w=D-p,N=x-M,A=(u*w+I*N)/h,Z=(-I*w+u*N)/m,Y=Math.hypot(A,Z);let H=T,q=E,F=C;if(Y<=1.04){const L=ve(A,Z,k,0),G=L>=0?c[L]:0,[mt,ft,nt]=Je(G,n.chromaDepth,n.lumAssist);let U=.7;Y>.94&&(U=Math.max(0,U*(1-(Y-.94)/.12)));const _t=.05*Math.sin(Y*12+Math.atan2(Z,A)*3-o*.002);U=Math.max(0,Math.min(1,U+_t)),H=T*(1-U)+mt*255*U,q=E*(1-U)+ft*255*U,F=C*(1-U)+nt*255*U}if(n.nightShift>0&&(F*=1-.4*n.nightShift,q*=1-.08*n.nightShift,H=Math.min(255,H+14*n.nightShift)),n.glareIntensity>0){const L=(D-P)*(D-P)+(x-B)*(x-B),G=n.glareIntensity*220*Math.exp(-L/(2*9*9));H+=G,q+=G,F+=G}if(n.noiseSigma>0){const L=wo(e)*n.noiseSigma;H+=L,q+=L,F+=L}const j=(x*i+D)*4;a[j]=Math.max(0,Math.min(255,Math.round(H))),a[j+1]=Math.max(0,Math.min(255,Math.round(q))),a[j+2]=Math.max(0,Math.min(255,Math.round(F))),a[j+3]=255}return a}let Nt=0,Q=null,lt=null;const he=document.querySelectorAll(".tab-btn"),Ao=document.querySelectorAll(".panel");he.forEach(s=>{s.addEventListener("click",()=>{const o=s.dataset.tab;he.forEach(t=>{const e=t.dataset.tab===o;t.classList.toggle("active",e),t.setAttribute("aria-selected",String(e))}),Ao.forEach(t=>{t.classList.toggle("active",t.id===`panel-${o}`)})})});const Te=document.getElementById("emit-stage"),Io=document.getElementById("orb-canvas"),te=document.getElementById("emit-text"),ue=document.getElementById("stat-bytes"),To=document.getElementById("stat-blocks"),Ro=document.getElementById("stat-eta"),Co=document.getElementById("stat-carousel"),zt=document.getElementById("opt-theme"),Ct=document.getElementById("opt-chroma"),Po=document.getElementById("val-chroma"),Ht=document.getElementById("opt-lum"),ko=document.getElementById("val-lum"),Vt=document.getElementById("opt-reduced"),ge=new URLSearchParams(window.location.search);ge.has("text")&&(te.value=ge.get("text")||"");const Re=window.matchMedia("(prefers-reduced-motion: reduce)").matches;Vt.checked=Re;async function Ce(){const s=te.value;Nt=Nt+1&3;try{Q=await ao(s,Nt,!0),lt?.setMessage(Q);const o=Q.compressed?" (deflate圧縮)":"";ue.textContent=`${Q.rawByteLength} B → ${Q.encodedByteLength} B${o}`,To.textContent=`${Q.totalBlocks} ブロック`;const t=Q.totalBlocks*8*dt/1e3;Ro.textContent=`推定 ${t.toFixed(1)} 秒`}catch(o){ue.textContent=o instanceof Error?o.message:"エンコードエラー"}}try{lt=new xo(Io,{theme:"light",chromaDepth:1,lumAssist:0,slotDurationMs:dt,reducedMotion:Re}),lt.start(s=>{const o=lt.getCurrentSlotInfo(s);o.totalBlocks>0&&(Co.textContent=`Block ${o.blockIndex+1} / ${o.totalBlocks}`)})}catch(s){Te.innerHTML=`<p style="color:#ff3b30">WebGL2初期化に失敗しました: ${String(s)}</p>`}te.addEventListener("input",()=>{Ce()});zt.addEventListener("change",()=>{const s=zt.value==="dark";Te.classList.toggle("dark",s),lt?.setOptions({theme:s?"dark":"light"})});Ct.addEventListener("input",()=>{Po.textContent=`${Ct.value}%`,lt?.setOptions({chromaDepth:Number(Ct.value)/100})});Ht.addEventListener("input",()=>{const s=Number(Ht.value)/10;ko.textContent=`${s.toFixed(1)}%`,lt?.setOptions({lumAssist:s/100})});Vt.addEventListener("change",()=>{lt?.setOptions({reducedMotion:Vt.checked})});Ce();function Pe(s,o,t,e,n=!0){if(n&&s.clearRect(0,0,o,t),!e.ellipse.valid)return;const i=o/_,a=t/_,r=e.ellipse;s.save(),s.strokeStyle=r.tiltWarning?"#ff9500":"rgba(52, 199, 89, 0.9)",s.lineWidth=2,s.beginPath(),s.ellipse(r.cx*i,r.cy*a,r.a*i,r.b*a,r.phi,0,Math.PI*2),s.stroke();const c=Math.cos(r.phi),d=Math.sin(r.phi),g=c*c*r.a+d*d*r.b,p=c*d*(r.a-r.b),M=p,l=d*d*r.a+c*c*r.b,h=e.rotationDeg*Math.PI/180;for(const m of Kt){const y=m.thetaCenter+h,u=m.rCenter*Math.cos(y),I=m.rCenter*Math.sin(y),k=(r.cx+g*u+p*I)*i,T=(r.cy+M*u+l*I)*a;if(m.isPilot)s.strokeStyle="#ffd60a",s.lineWidth=2,s.beginPath(),s.arc(k,T,5*(o/128),0,Math.PI*2),s.stroke();else{const E=e.zoneDiffs[m.id]||0,C=Math.min(1,Math.abs(E)*5);s.fillStyle=E>=0?`rgba(10, 132, 255, ${(.25+.75*C).toFixed(2)})`:`rgba(255, 69, 58, ${(.25+.75*C).toFixed(2)})`,s.beginPath(),s.arc(k,T,3.2*(o/128),0,Math.PI*2),s.fill()}}if(be.length>0){const m=.95*Math.cos(h),y=.95*Math.sin(h);s.strokeStyle="#ffd60a",s.lineWidth=1.5,s.beginPath(),s.moveTo(r.cx*i,r.cy*a),s.lineTo((r.cx+g*m+p*y)*i,(r.cy+M*m+l*y)*a),s.stroke()}s.restore()}const et=document.getElementById("scan-video"),yt=document.getElementById("scan-overlay"),pe=yt.getContext("2d"),Xt=document.getElementById("scan-progress-arc"),Mt=document.getElementById("scan-hint"),Zt=document.getElementById("btn-start-scan"),ee=document.getElementById("btn-stop-scan"),Bo=document.getElementById("btn-reset-scan"),Do=document.getElementById("opt-hud"),X=document.getElementById("scan-status-badge"),Fo=document.getElementById("tel-rot"),Lo=document.getElementById("tel-snr"),_o=document.getElementById("tel-blocks"),Uo=document.getElementById("tel-rs"),bt=document.getElementById("scan-block-pills"),ke=document.getElementById("scan-output"),wt=document.getElementById("btn-copy-result"),Pt=document.getElementById("btn-open-url"),oe=document.createElement("canvas");oe.width=_;oe.height=_;const ye=oe.getContext("2d",{willReadFrequently:!0});let Ft=null,st=null,Yt=!1,Lt=!1,ht="";function Oo(s){Do.checked?Pe(pe,yt.width,yt.height,s,!0):pe.clearRect(0,0,yt.width,yt.height),Fo.textContent=s.pilotLocked?`${s.rotationDeg.toFixed(0)}°`:"--°",Lo.textContent=s.pilotSnr.toFixed(2),_o.textContent=`${s.assembler.receivedCount} / ${s.assembler.totalBlocks}`,Uo.textContent=`${s.assembler.lastErrorsCorrected} B`;const o=s.assembler.totalBlocks>0?s.assembler.receivedCount/s.assembler.totalBlocks:0;if(Xt.style.strokeDashoffset=String(641*(1-o)),Xt.style.stroke=s.assembler.complete?"#34c759":"#0a84ff",s.assembler.totalBlocks>0&&bt.children.length!==s.assembler.totalBlocks){bt.innerHTML="";for(let t=0;t<s.assembler.totalBlocks;t++){const e=document.createElement("span");e.className="block-pill",bt.appendChild(e)}}s.assembler.receivedMask.forEach((t,e)=>{const n=bt.children[e];n&&n.classList.toggle("ok",t)}),s.assembler.complete&&s.assembler.text!==null?(ht=s.assembler.text,X.textContent="復号完了",X.className="status-badge done",Mt.textContent="読み取り完了！",ke.textContent=ht,wt.disabled=!1,/^https?:\/\/\S+$/i.test(ht.trim())?(Pt.href=ht.trim(),Pt.classList.remove("disabled")):Pt.classList.add("disabled")):s.ellipse.tiltWarning?(X.textContent="傾き注意",X.className="status-badge",Mt.textContent="画面に対してもう少し正面に近づけてください"):s.pilotLocked?(X.textContent="受信中",X.className="status-badge locked",Mt.textContent=s.assembler.totalBlocks>1?`受信中 (${s.assembler.receivedCount}/${s.assembler.totalBlocks}) — そのまま動かさずにお待ちください`:"パイロットロック完了 — 復号中..."):s.ellipse.valid&&(X.textContent="クラウド検出",X.className="status-badge",Mt.textContent="パイロット同期中...（距離 20〜30cm）")}function jt(s){if(!(!Lt||!st)){if(!Yt&&et.readyState>=2&&et.videoWidth>0){const o=et.videoWidth,t=et.videoHeight,e=Math.min(o,t),n=(o-e)*.5,i=(t-e)*.5;ye.drawImage(et,n,i,e,e,0,0,_,_);const a=ye.getImageData(0,0,_,_);Yt=!0,st.postMessage({type:"frame",buffer:a.data.buffer,timeMs:s,size:_},[a.data.buffer])}"requestVideoFrameCallback"in HTMLVideoElement.prototype?et.requestVideoFrameCallback(o=>jt(o)):requestAnimationFrame(o=>jt(o))}}Zt.addEventListener("click",async()=>{try{Ft=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"},width:{ideal:1280},height:{ideal:720},frameRate:{ideal:30}},audio:!1}),et.srcObject=Ft,await et.play(),st?.terminate(),st=new Worker(new URL(""+new URL("worker-BEu21SKr.js",import.meta.url).href,import.meta.url),{type:"module"}),st.postMessage({type:"init",slotDurationMs:dt}),st.onmessage=s=>{Yt=!1,s.data.type==="telemetry"&&Oo(s.data.telemetry)},Lt=!0,Zt.disabled=!0,ee.disabled=!1,X.textContent="スキャン中",jt(performance.now())}catch(s){Mt.textContent=`カメラ起動エラー（HTTPS環境が必要です）: ${String(s)}`}});function No(){Lt=!1,Ft?.getTracks().forEach(s=>s.stop()),Ft=null,et.srcObject=null,st?.terminate(),st=null,Zt.disabled=!1,ee.disabled=!0,X.textContent="停止",X.className="status-badge"}ee.addEventListener("click",No);Bo.addEventListener("click",()=>{st?.postMessage({type:"reset"}),Xt.style.strokeDashoffset="641",bt.innerHTML="",ke.textContent="ここに読み取ったテキストが表示されます",wt.disabled=!0,Pt.classList.add("disabled"),X.textContent=Lt?"スキャン中":"待機中",X.className="status-badge"});wt.addEventListener("click",async()=>{ht&&(await navigator.clipboard.writeText(ht),wt.textContent="コピーしました",setTimeout(()=>{wt.textContent="コピー"},1500))});const qo=document.getElementById("sim-camera-canvas"),Go=qo.getContext("2d"),Wo=document.getElementById("sim-hud-canvas"),qt=Wo.getContext("2d"),Gt=document.getElementById("btn-sim-toggle"),$o=document.getElementById("btn-sim-reset"),at=document.getElementById("sim-status"),Be=document.getElementById("sim-rot"),De=document.getElementById("sim-tilt"),Fe=document.getElementById("sim-tremor"),Le=document.getElementById("sim-noise"),_e=document.getElementById("sim-night"),Ue=document.getElementById("sim-glare"),zo=document.getElementById("sim-tel-rot"),Ho=document.getElementById("sim-tel-snr"),Vo=document.getElementById("sim-tel-blocks"),Xo=document.getElementById("sim-tel-time"),Oe=document.getElementById("sim-output"),gt=(s,o,t)=>{const e=document.getElementById(o);s.addEventListener("input",()=>{e.textContent=t(Number(s.value))})};gt(Be,"val-sim-rot",s=>`${s}°`);gt(De,"val-sim-tilt",s=>`${s}°`);gt(Fe,"val-sim-tremor",s=>`${(s/10).toFixed(1)} px`);gt(Le,"val-sim-noise",s=>`${s}`);gt(_e,"val-sim-night",s=>`${s}%`);gt(Ue,"val-sim-glare",s=>`${s}%`);let vt=!1,Rt=null,Ne=0,kt=137;const qe=new uo(dt);function Ge(){qe.reset(),Ne=performance.now(),kt=137,Oe.textContent="復号中...",at.textContent=vt?"実行中":"停止中",at.className="status-badge"}$o.addEventListener("click",Ge);Gt.addEventListener("click",()=>{if(vt){vt=!1,Rt!==null&&window.clearInterval(Rt),Rt=null,Gt.textContent="シミュレーション開始",at.textContent="停止中",at.className="status-badge";return}vt=!0,Ge(),Gt.textContent="停止",at.textContent="実行中",at.className="status-badge locked",Rt=window.setInterval(async()=>{if(!Q||!vt)return;kt+=1e3/30;const s=So(Q,kt,{rotationDeg:Number(Be.value),tiltDeg:Number(De.value),tremorPx:Number(Fe.value)/10,noiseSigma:Number(Le.value),nightShift:Number(_e.value)/100,glareIntensity:Number(Ue.value)/100,chromaDepth:Number(Ct.value)/100,lumAssist:Number(Ht.value)/1e3,theme:zt.value==="dark"?"dark":"light"}),o=new ImageData(new Uint8ClampedArray(s),_,_);Go.putImageData(o,0,0);const t=await qe.processFrame(s,kt);qt.fillStyle="#0c0f18",qt.fillRect(0,0,_,_),Pe(qt,_,_,t,!1),zo.textContent=t.pilotLocked?`${t.rotationDeg.toFixed(0)}°`:"--°",Ho.textContent=t.pilotSnr.toFixed(2),Vo.textContent=`${t.assembler.receivedCount} / ${t.assembler.totalBlocks}`,Xo.textContent=`${((performance.now()-Ne)/1e3).toFixed(1)}s`,t.assembler.complete&&t.assembler.text!==null&&(Oe.textContent=t.assembler.text,at.textContent="復号完了！",at.className="status-badge done")},33)});
//# sourceMappingURL=index-BpVbLnk_.js.map
