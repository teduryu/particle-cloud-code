(function(){const t=document.createElement("link").relList;if(t&&t.supports&&t.supports("modulepreload"))return;for(const n of document.querySelectorAll('link[rel="modulepreload"]'))o(n);new MutationObserver(n=>{for(const s of n)if(s.type==="childList")for(const r of s.addedNodes)r.tagName==="LINK"&&r.rel==="modulepreload"&&o(r)}).observe(document,{childList:!0,subtree:!0});function e(n){const s={};return n.integrity&&(s.integrity=n.integrity),n.referrerPolicy&&(s.referrerPolicy=n.referrerPolicy),n.crossOrigin==="use-credentials"?s.credentials="include":n.crossOrigin==="anonymous"?s.credentials="omit":s.credentials="same-origin",s}function o(n){if(n.ep)return;n.ep=!0;const s=e(n);fetch(n.href,s)}})();const j=[{rMin:0,rMax:.24,sectors:4,phase:0},{rMin:.24,rMax:.48,sectors:12,phase:.31},{rMin:.48,rMax:.72,sectors:20,phase:.62},{rMin:.72,rMax:.96,sectors:30,phase:.17}],Ro=[[1,11,1],[1,2,1],[2,7,-1],[2,9,-1],[3,16,1],[3,29,1],[3,21,-1],[3,5,-1]],Tt=2*Math.PI;function _o(){const i=[];let t=0;return j.forEach((e,o)=>{const n=Tt/e.sectors;for(let s=0;s<e.sectors;s++){const r=Ro.find(a=>a[0]===o&&a[1]===s);i.push({id:i.length,ring:o,sector:s,rCenter:o===0?.15:.5*(e.rMin+e.rMax),thetaCenter:Gt((s+e.phase)*n),pilotSign:r?r[2]:0,dataIndex:r?-1:t++})}}),i}function Gt(i){const t=i%Tt;return t<0?t+Tt:t}const At=_o(),Co=At.filter(i=>i.pilotSign===0),Lo=At.filter(i=>i.pilotSign!==0),yt=At.length,at=Co.length,ne=j.map((i,t)=>j.slice(0,t).reduce((e,o)=>e+o.sectors,0));function Ke(i,t,e=0){const o=Math.hypot(i,t),n=j.findIndex(l=>o>=l.rMin&&o<l.rMax);if(n<0)return-1;const{sectors:s,phase:r}=j[n],a=Gt(Math.atan2(t,i)-e)/Tt*s-r+.5,c=(Math.floor(a)%s+s)%s;return ne[n]+c}function Qe(i,t,e=0){const o=Math.hypot(i,t),n=j.findIndex(d=>o>=d.rMin&&o<d.rMax);if(n<0||o<.05)return 0;const{rMin:s,rMax:r,sectors:a,phase:c}=j[n],l=Gt(Math.atan2(t,i)-e)/Tt*a-c+.5,h=l-Math.floor(l),f=Math.min(1,Math.min(h,1-h)/.16),p=n===0?1:Math.min(1,(o-s)/.035),u=Math.min(1,(r-o)/.035);return f*p*u}const It=(i,t,e)=>{const o=Math.max(0,Math.min(1,(e-i)/(t-i)));return o*o*(3-2*o)};function Ce(i,t,e){const{sectors:o,phase:n}=j[t],s=Gt(e)/Tt*o-n+o,r=Math.floor(s),a=i[ne[t]+r%o],c=i[ne[t]+(r+1)%o];return a+(c-a)*It(Ot,1-Ot,s-r)}const kt=.03,Ot=.36;function Es(i,t,e,o=0){const n=Math.hypot(t,e);if(n>1.04)return 0;const s=Math.atan2(e,t)-o;let r=Ce(i,0,s);for(let a=1;a<j.length;a++){const c=It(j[a].rMin-kt,j[a].rMin+kt,n);c>0&&(r+=(Ce(i,a,s)-r)*c)}return r*It(0,.04,n)*(1-It(.95,1.03,n))}const Po=[50,1e3/15,100],Je=Po[1],xs=.6,to=16.7,$t=[131/255,174/255,252/255],Zt=[43/255,185/255,251/255],Kt=[96/255,129/255,243/255],Qt=[0/255,138/255,243/255];function Le(i,t,e,o,n){const s=.5*Math.min(.5,Math.max(0,n));if(s<=1e-6)return t;if(o<s){if(i===t)return t;const r=.5+.5*(o/s),a=.5-.5*Math.cos(Math.PI*r);return i+(t-i)*a}if(o>1-s){if(t===e)return t;const r=.5*((o-(1-s))/s),a=.5-.5*Math.cos(Math.PI*r);return t+(e-t)*a}return t}function Io(i,t,e=Je,o=to,n=new Float32Array(yt)){const s=i.length;if(s===0)return n.fill(0),n;const r=Math.floor(t/e),a=t/e-r,c=o/e,l=(r%s+s)%s,h=i[(l+s-1)%s],f=i[l],p=i[(l+1)%s],u=l%2===0?1:-1;for(const d of At)n[d.id]=d.pilotSign!==0?d.pilotSign*Le(-u,u,-u,a,c):Le(h[d.dataIndex],f[d.dataIndex],p[d.dataIndex],a,c);return n}const Uo=8801531,Do=11994318,eo=new Uint32Array(256);(function(){for(let t=0;t<256;t++){let e=t<<16;for(let o=0;o<8;o++)e<<=1,e&16777216&&(e^=Uo);eo[t]=e&16777215}})();function pe(i,t=0,e=i.length-t){if(t<0||e<0||t+e>i.length)throw new RangeError(`crc24 slice out of bounds: offset=${t}, length=${e}, data.length=${i.length}`);let o=Do;const n=t+e;for(let s=t;s<n;s++){const r=(o>>16^i[s])&255;o=(o<<8^eo[r])&16777215}return o}const ot=256,Bo=[367,435,457],ko=8,oo=3,K=new Int8Array(ot*2*3);for(let i=0;i<ot;i++)for(let t=0;t<2;t++){const e=t<<8|i;for(let o=0;o<3;o++){let n=e&Bo[o],s=0;for(;n;)s^=n&1,n>>=1;K[(i*2+t)*3+o]=s?1:-1}}function Et(i){return i*8+ko}function Oo(i){const t=Et(i.length),e=new Int8Array(t*3);let o=0;for(let n=0;n<t;n++){const s=n<i.length*8?i[n>>3]>>7-(n&7)&1:0,r=(o*2+s)*3;e[3*n]=K[r],e[3*n+1]=K[r+1],e[3*n+2]=K[r+2],o=(s<<8|o)>>1}return e}const No=new Float32Array(ot),Go=new Float32Array(ot);let bt=new Uint8Array(0);function Wo(i,t){const e=Et(t),o=t*8;bt.length<e*ot&&(bt=new Uint8Array(e*ot));let n=No,s=Go;n.fill(-1e9),n[0]=0;for(let c=0;c<e;c++){const l=i[3*c],h=i[3*c+1],f=i[3*c+2],p=c*ot;for(let d=0;d<ot;d++){const g=d>>7;if(g&&c>=o){s[d]=-1e9;continue}const x=(d&127)<<1,v=(x*2+g)*3,R=v+6,m=n[x]+K[v]*l+K[v+1]*h+K[v+2]*f,T=n[x+1]+K[R]*l+K[R+1]*h+K[R+2]*f;T>m?(s[d]=T,bt[p+d]=1):(s[d]=m,bt[p+d]=0)}const u=n;n=s,s=u}const r=new Uint8Array(t);let a=0;for(let c=e-1;c>=0;c--)c<o&&a>>7&&(r[c>>3]|=1<<7-(c&7)),a=(a&127)<<1|bt[c*ot+a];return r}function so(i,t){return t===0?i:so(t,i%t)}const Pe=new Map;function no(i,t){let e=Pe.get(t);if(e===void 0){for(e=Math.round(t*.618);so(e,t)!==1;)e++;Pe.set(t,e)}const o=i%(t*3),n=o%t*e%t,s=(Math.floor(o/t)+n)%3;return 3*n+s}const Ho=["https://www.google.com/search?q= https://www.youtube.com/watch?v= https://youtu.be/ ","https://github.com/ https://x.com/ https://twitter.com/ https://www.instagram.com/ https://note.com/ ","https://maps.app.goo.gl/ https://docs.google.com/document/d/ https://drive.google.com/file/d/ ","https://example.com/index.html https://www.amazon.co.jp/dp/ https://ja.wikipedia.org/wiki/ https://qiita.com/ ","https://user.github.io/project/ https://app.vercel.app/ https://site.pages.dev/ https://api.workers.dev/ ","https://www.city.tokyo.lg.jp/ https://www.u-tokyo.ac.jp/ https://shop.co.jp/ https://blog.ne.jp/ https://event.or.jp/ ","http://localhost:3000/ http://192.168.1.1/ mailto:info@example.com user.name@gmail.com ","WIFI:T:WPA;S:network;P:password;; BEGIN:VCARD VERSION:3.0 TEL:+81-90-0000-0000 END:VCARD ","/about /contact /login /news /item /user /page /posts /blog /docs /products /category /images/photo.jpg /file.pdf ","?id=1 &page=2 &lang=ja ?utm_source=qr&utm_medium=code&utm_campaign=2026 #section ?ref=share &t=10s ","Hello, world! Thank you. Please open this link. The password is on the card. See you at the station at 10:30. ","connect device share hello test message data camera screen project event ticket member school office ","2026/12/31 2027-01-01 12:00 0123456789 1000 2000 100 50% ","こんにちは。ありがとうございます。よろしくお願いします。お疲れ様です。これはテストです。","東京都 大阪府 京都市 駅前 集合 時間 場所 明日 今日 です ます でした ました してください しました ","について という ものです することができます ください。ですか？ サイト アプリ スマートフォン カメラ テスト メッセージ リンク ","https://"].join(""),$=5,io=16,Ie=1<<io,ie=new Int32Array(4096);function ro(i){if(i>2047)return 4095;if(i<-2047)return 1;const t=i&127,e=(i>>7)+16;return Ue[e]*(128-t)+Ue[e+1]*t+64>>7}const Ue=[1,2,4,6,10,17,27,45,74,120,194,311,488,747,1101,1546,2048,2550,2995,3349,3608,3785,3902,3976,4022,4051,4069,4079,4086,4090,4092,4094,4095];{let i=0;for(let t=-2047;t<=2047;t++){const e=ro(t);for(let o=i;o<=e;o++)ie[o]=t;i=Math.max(i,e+1)}for(let t=i;t<4096;t++)ie[t]=2047}const De=[40960,25206,18204,14247,11703,9930,8623,7620,6826,6183,5650];class ge{probs=Array.from({length:$},()=>new Uint16Array(Ie).fill(32768));counts=Array.from({length:$},()=>new Uint8Array(Ie));weights=new Int32Array($*8);slots=new Int32Array($);inputs=new Int32Array($);hashes=new Int32Array($);history=0;partial=1;weightSet=0;p=2048;constructor(){for(let t=0;t<this.weights.length;t++)this.weights[t]=22e3;this.startByte()}clone(){const t=Object.create(ge.prototype);return Object.assign(t,{probs:this.probs.map(e=>e.slice()),counts:this.counts.map(e=>e.slice()),weights:this.weights.slice(),slots:this.slots.slice(),inputs:this.inputs.slice(),hashes:this.hashes.slice(),history:this.history,partial:this.partial,weightSet:this.weightSet,p:this.p})}startByte(){let t=0;for(let e=0;e<$;e++)this.hashes[e]=Math.imul(t+e+1,789269575)|0,t=Math.imul(t^(this.history>>>8*e&255)+1,1028477387)|0;this.partial=1}predict(){let t=0,e=0;for(let o=0;o<$;o++){const n=Math.imul(this.hashes[o]^Math.imul(this.partial,2654435761),1540483477)>>>32-io|0;this.slots[o]=n;const s=this.counts[o][n];s>0&&(e=o);const r=ie[this.probs[o][n]>>4];this.inputs[o]=s===0?0:s===1?r*3>>2:r}this.weightSet=e*$;for(let o=0;o<$;o++)t+=this.inputs[o]*this.weights[this.weightSet+o];return this.p=Math.max(1,Math.min(4095,ro(Math.max(-2047,Math.min(2047,Math.trunc(t/65536)))))),this.p}update(t){const e=(t<<12)-this.p;for(let o=0;o<$;o++){const n=this.weightSet+o;this.weights[n]+=this.inputs[o]*e*6+8192>>14;const s=this.slots[o],r=this.counts[o][s],a=t?65535:0,c=this.probs[o][s];this.probs[o][s]=c+Math.trunc((a-c)*De[r]/65536),r<De.length-1&&(this.counts[o][s]=r+1)}this.partial=this.partial<<1|t,this.partial>=256&&(this.history=this.history<<8|this.partial&255|0,this.startByte())}}let wt=null;function ao(){if(!wt){wt=new ge;for(const i of new TextEncoder().encode(Ho))for(let t=7;t>=0;t--)wt.predict(),wt.update(i>>t&1)}return wt.clone()}const re=96;function co(i,t,e){return i+Math.floor((t-i)*e/4096)}function Xo(i){const t=ao(),e=[];let o=0,n=4294967295;const s=(r,a)=>{const c=co(o,n,a);for(r?n=c:o=c+1;Math.floor(o/16777216)===Math.floor(n/16777216);)e.push(Math.floor(n/16777216)),o=o%16777216*256,n=n%16777216*256+255};i.forEach((r,a)=>{a>0&&s(0,re);for(let c=7;c>=0;c--){const l=r>>c&1;s(l,t.predict()),t.update(l)}}),s(1,re);for(let r=0;r<=4;r++){const a=256**(4-r),c=Math.ceil(o/a)*a;if(c<=n){for(let l=0;l<r;l++)e.push(Math.floor(c/256**(3-l))&255);break}}for(;e.length>0&&e[e.length-1]===0;)e.pop();return Uint8Array.from(e)}function qo(i,t=65536){const e=ao(),o=[];let n=0;const s=()=>n<i.length?i[n++]:(n++,0);let r=0,a=4294967295,c=0;for(let h=0;h<4;h++)c=c*256+s();const l=h=>{const f=co(r,a,h),p=c<=f?1:0;for(p?a=f:r=f+1;Math.floor(r/16777216)===Math.floor(a/16777216);)r=r%16777216*256,a=a%16777216*256+255,c=c%16777216*256+s();return p};for(;o.length<t;){if(o.length>0&&l(re))return Uint8Array.from(o);if(n>i.length+8)return null;let h=1;for(;h<256;){const f=l(e.predict());e.update(f),h=h<<1|f}o.push(h&255)}return null}const zo=6,Mt=4,ve=at-Mt,Wt=3,ae=[6,8,10,12,14,16,18,20,23,26,30,35,41,48,56,66,78,92,110,128],lo=16,ho=ae[ae.length-1],fo=0,uo=1,mo=(()=>{const i=[],t=(e,o)=>{const n=Math.ceil(Et(e)*oo/ve);i.push({id:i.length,frameBytes:e,blocks:o,period:n*2*o})};for(const e of ae)t(e,1);for(let e=2;e<=lo;e++)t(ho,e);return i})();function Me(i){return i.blocks>1?2:1}function Nt(i){return i.frameBytes-Me(i)-Wt}const Vo=lo*(ho-2-Wt);function Be(i,t){let e=Math.imul(i^2654435769,2246822507)^Math.imul(t+2135587861,3266489909);return e=Math.imul(e^e>>>15,739982445),e=Math.imul(e^e>>>12,695872825),(e^e>>>15)>>>0}const ke=new Map;function ce(i,t){const e=i.id*65536+t;let o=ke.get(e);if(o)return o;const n=Uint8Array.from({length:at},(a,c)=>c),s=new Int8Array(at);let r=Be(zo*1e3+i.id,t);for(let a=at-1;a>=0;a--){r=Be(r,a);const c=(r>>>8)%(a+1),l=n[a];n[a]=n[c],n[c]=l,s[a]=r&1?1:-1}return o={cell:n,sign:s},ke.set(e,o),o}function po(i,t){return Math.floor(t/i.blocks)*ve}function jo(i,t,e,o){const n=Me(i),s=new Uint8Array(i.frameBytes);s[0]=t<<7|Nt(i)-o.length,n>1&&(s[1]=e),s.set(o,n);const r=i.frameBytes-Wt,a=pe(s,0,r);return s[r]=a>>16,s[r+1]=a>>8&255,s[r+2]=a&255,s}function bs(i){const t=new TextEncoder().encode(i),e=t.length>0?Xo(t):t,o=e.length<t.length,n=o?e:t,s=mo.find(f=>Nt(f)*f.blocks>=n.length);if(!s)throw new Error(`長すぎるため送れません（圧縮後 ${n.length} B / 上限 ${Vo} B）`);const r=Nt(s),a=pe(n)&255,c=[];for(let f=0;f<s.blocks;f++){const p=n.subarray(f*r,(f+1)*r);c.push(Oo(jo(s,o?uo:fo,a,p)))}const l=Et(s.frameBytes),h=[];for(let f=0;f<s.period;f++){const{cell:p,sign:u}=ce(s,f),d=c[f%s.blocks],g=po(s,f),x=new Int8Array(at);for(let v=0;v<at;v++)x[p[v]]=v<Mt?u[v]:u[v]*d[no(g+v-Mt,l)];h.push(x)}return{text:i,format:s,compressed:o,rawByteLength:t.length,encodedByteLength:n.length,slotStates:h}}const Oe=1.04,Ne=6,Ge=3,Yo=640,$o=90;class Ut{slots=new Map;evidence=0;locked=null;tag=-1;encoding=fo;bodies=new Map;text=null;attempted=new Map;reset(){this.slots.clear(),this.evidence=0,this.locked=null,this.tag=-1,this.bodies.clear(),this.attempted.clear(),this.text=null}setSlot(t,e){const o=this.slots.get(t);if(o&&(this.evidence-=Ut.weigh(o)),this.evidence+=Ut.weigh(e),this.slots.set(t,e),this.slots.size>Yo){const n=Math.min(...this.slots.keys());this.evidence-=Ut.weigh(this.slots.get(n)),this.slots.delete(n)}}static weigh(t){let e=0;for(let o=0;o<t.length;o++)e+=Math.min(1,Math.abs(t[o])/Ge);return e}decode(){if(this.text!==null||this.slots.size===0)return this.getStatus();if(this.locked)this.decodeBlocks(this.locked.format,this.locked.offset);else for(const t of this.rankCandidates())if(this.decodeBlocks(t.format,t.offset))break;return this.getStatus()}usable(t){return this.evidence*ve/at/(Et(t.frameBytes)*t.blocks)}rankCandidates(){const t=[],e=Math.max(...this.slots.keys()),o=[...this.slots].filter(([n])=>e-n<$o);for(const n of mo)if(!(this.usable(n)<Oe))for(let s=0;s<n.period;s+=2){let r=0,a=1e-6;for(const[l,h]of o){const{cell:f,sign:p}=ce(n,We(l+s,n.period));for(let u=0;u<Mt;u++){const d=Math.max(-4,Math.min(4,h[f[u]]));r+=d*p[u],a+=d*d}}const c=r/Math.sqrt(a);c<2.2||(t.length<Ne||c>t[t.length-1].score)&&(t.push({format:n,offset:s,score:c}),t.sort((l,h)=>h.score-l.score),t.length>Ne&&t.pop())}return t}decodeBlocks(t,e){const o=Et(t.frameBytes);let n=!1;for(let s=0;s<t.blocks;s++){if(this.bodies.has(s))continue;const r=new Float32Array(o*oo);let a=0;for(const[l,h]of this.slots){const f=We(l+e,t.period);if(f%t.blocks!==s)continue;const{cell:p,sign:u}=ce(t,f),d=po(t,f);for(let g=Mt;g<at;g++){const x=h[p[g]];r[no(d+g-Mt,o)]+=x*u[g],a+=Math.min(1,Math.abs(x)/Ge)}}if(a<o*Oe)continue;if(this.locked){if(a<(this.attempted.get(s)??0)*1.03)continue;this.attempted.set(s,a)}const c=Wo(r,t.frameBytes);if(this.acceptFrame(t,e,s,c))n=!0;else if(!this.locked)return n}return n}acceptFrame(t,e,o,n){const s=t.frameBytes-Wt;if(pe(n,0,s)!==(n[s]<<16|n[s+1]<<8|n[s+2]))return!1;const r=Me(t),a=n[0]&127;if(a>Nt(t))return!1;const c=r>1?n[1]:0;return this.bodies.size>0&&c!==this.tag&&this.bodies.clear(),this.locked={format:t,offset:e},this.tag=c,this.encoding=n[0]>>7,this.bodies.set(o,n.slice(r,s-a)),this.bodies.size===t.blocks&&this.finish(t),!0}finish(t){const e=Array.from({length:t.blocks},(r,a)=>this.bodies.get(a)),o=new Uint8Array(e.reduce((r,a)=>r+a.length,0));let n=0;for(const r of e)o.set(r,n),n+=r.length;const s=this.encoding===uo?qo(o):o;if(!s){this.reset();return}try{this.text=new TextDecoder("utf-8",{fatal:!0}).decode(s)}catch{this.reset()}}getStatus(){const t=this.locked?.format??null,e=this.text!==null,o=e?1:t?Math.min(.97,Math.max(this.bodies.size/t.blocks,this.usable(t)/1.3)):Math.min(.9,this.evidence/400);return{complete:e,text:this.text,progress:o,receivedBlocks:this.bodies.size,totalBlocks:t?.blocks??0,frameBytes:t?.frameBytes??null,collectedSlots:this.slots.size}}}function We(i,t){return(i%t+t)%t}const S=120,Q=16,G=S*Q,Te=.96;function ws(){return{timeMs:0,signal:new Float32Array(G),weight:new Float32Array(G)}}function Ht(i){return(i+.5)/Q*Te}function go(i){return(i+.5)/S*2*Math.PI}const le=new Float32Array(256);for(let i=0;i<256;i++){const t=i/255;le[i]=t<=.04045?t/12.92:((t+.055)/1.055)**2.4}const He=253;function Fs(i,t,e,o){const{signal:n,weight:s}=o;n.fill(0),s.fill(0);const r=Math.cos(e.phi),a=Math.sin(e.phi),c=Math.ceil(Math.max(e.a,e.b))+1,l=Math.max(0,Math.floor(e.cx-c)),h=Math.min(t-1,Math.ceil(e.cx+c)),f=Math.max(0,Math.floor(e.cy-c)),p=Math.min(t-1,Math.ceil(e.cy+c)),u=Q/Te,d=S/(2*Math.PI);for(let g=f;g<=p;g++)for(let x=l;x<=h;x++){const v=x-e.cx,R=g-e.cy,m=(r*v+a*R)/e.a,T=(-a*v+r*R)/e.b,b=Math.floor(Math.hypot(m,T)*u);if(b>=Q)continue;const w=(g*t+x)*4,A=i[w],P=i[w+1];if(A>=He||P>=He)continue;let U=Math.atan2(a*m+r*T,r*m-a*T);U<0&&(U+=2*Math.PI);const y=b*S+Math.floor(U*d)%S;n[y]+=le[A]-le[P],s[y]+=1}for(let g=0;g<G;g++)s[g]>0&&(n[g]/=s[g])}const Ee=0,xe=1,be=2,we=3,vo=4,Mo=5,To=6,Eo=7,xo=8,bo=9,wo=10,Fo=11,q=new Float64Array(9),H=new Float64Array(9),z=new Float64Array(9),Ct=new Float64Array(9),ut=new Float64Array(9),Z=new Float64Array(9),F=new Float64Array(9),Ft=new Float64Array(9),Xe=new Float64Array(3),nt=new Float64Array(3),X=new Float64Array(3),Lt=new Float64Array(3),Xt=64,dt=new Float64Array(Xt),qe=new Float64Array(Xt),Jt=new Float64Array(Xt),pt=new Float64Array(Fo);function Zo(i,t){for(let e=1;e<t;e++){const o=i[e];let n=e-1;for(;n>=0&&i[n]>o;)i[n+1]=i[n],n--;i[n+1]=o}}function Ko(i,t){const e=t>>1;return(t&1)===1?i[e]:.5*(i[e-1]+i[e])}function Qo(i,t){const e=i[0],o=i[1],n=i[2],s=i[3],r=i[4],a=i[5],c=i[6],l=i[7],h=i[8],f=r*h-a*l,p=n*l-o*h,u=o*a-n*r,d=e*f+o*(a*c-s*h)+n*(s*l-r*c);if(Math.abs(d)<1e-12)return!1;const g=1/d;return t[0]=f*g,t[1]=p*g,t[2]=u*g,t[3]=(a*c-s*h)*g,t[4]=(e*h-n*c)*g,t[5]=(n*s-e*a)*g,t[6]=(s*l-r*c)*g,t[7]=(o*c-e*l)*g,t[8]=(e*r-o*s)*g,!0}function Jo(i,t,e,o){const n=t-i*i/3,s=2*i*i*i/27-i*t/3+e,r=.25*s*s+n*n*n/27,a=-i/3;if(r>1e-12){const p=Math.sqrt(r),u=Math.cbrt(-.5*s+p),d=Math.cbrt(-.5*s-p);return o[0]=u+d+a,1}const c=Math.sqrt(Math.max(0,-(n*n*n)/27));if(c<1e-15)return o[0]=a,1;const l=Math.max(-1,Math.min(1,-.5*s/c)),h=Math.acos(l),f=2*Math.cbrt(c);return o[0]=f*Math.cos(h/3)+a,o[1]=f*Math.cos((h+2*Math.PI)/3)+a,o[2]=f*Math.cos((h+4*Math.PI)/3)+a,3}function ts(i,t){let e=-1,o=0,n=0,s=0;for(let a=0;a<3;a++){const c=a===2?3:0,l=a===0?3:6,h=i[c+1]*i[l+2]-i[c+2]*i[l+1],f=i[c+2]*i[l+0]-i[c+0]*i[l+2],p=i[c+0]*i[l+1]-i[c+1]*i[l+0],u=h*h+f*f+p*p;u>e&&(e=u,o=h,n=f,s=p)}if(e<1e-24)return!1;const r=1/Math.sqrt(e);return t[0]=o*r,t[1]=n*r,t[2]=s*r,!0}function es(i,t,e,o,n){let s=0,r=0,a=0;for(let E=0;E<o;E++){const M=e[E];M<=0||(s+=M,r+=M*i[E],a+=M*t[E])}if(s<6)return!1;r/=s,a/=s;let c=0;for(let E=0;E<o;E++){const M=e[E];if(M<=0)continue;const W=i[E]-r,O=t[E]-a;c+=M*(W*W+O*O)}const l=Math.sqrt(c/s);if(l<1e-5)return!1;const h=1/l;q.fill(0),H.fill(0),z.fill(0);for(let E=0;E<o;E++){const M=e[E];if(M<=0)continue;const W=(i[E]-r)*h,O=(t[E]-a)*h,lt=W*W,ht=W*O,ft=O*O;q[0]+=M*lt*lt,q[1]+=M*lt*ht,q[2]+=M*lt*ft,q[4]+=M*ht*ht,q[5]+=M*ht*ft,q[8]+=M*ft*ft,H[0]+=M*lt*W,H[1]+=M*lt*O,H[2]+=M*lt,H[3]+=M*ht*W,H[4]+=M*ht*O,H[5]+=M*ht,H[6]+=M*ft*W,H[7]+=M*ft*O,H[8]+=M*ft,z[0]+=M*W*W,z[1]+=M*W*O,z[2]+=M*W,z[4]+=M*O*O,z[5]+=M*O,z[8]+=M}if(q[3]=q[1],q[6]=q[2],q[7]=q[5],z[3]=z[1],z[6]=z[2],z[7]=z[5],!Qo(z,Ct))return!1;for(let E=0;E<3;E++)for(let M=0;M<3;M++)ut[E*3+M]=-(Ct[E*3+0]*H[M*3+0]+Ct[E*3+1]*H[M*3+1]+Ct[E*3+2]*H[M*3+2]);for(let E=0;E<3;E++)for(let M=0;M<3;M++)Z[E*3+M]=q[E*3+M]+H[E*3+0]*ut[0*3+M]+H[E*3+1]*ut[1*3+M]+H[E*3+2]*ut[2*3+M];F[0]=.5*Z[6],F[1]=.5*Z[7],F[2]=.5*Z[8],F[3]=-Z[3],F[4]=-Z[4],F[5]=-Z[5],F[6]=.5*Z[0],F[7]=.5*Z[1],F[8]=.5*Z[2];const f=F[0]+F[4]+F[8],p=F[4]*F[8]-F[5]*F[7],u=F[0]*F[8]-F[2]*F[6],d=F[0]*F[4]-F[1]*F[3],g=p+u+d,x=F[0]*p-F[1]*(F[3]*F[8]-F[5]*F[6])+F[2]*(F[3]*F[7]-F[4]*F[6]),v=Jo(-f,g,-x,Xe);let R=0,m=!1;for(let E=0;E<v;E++){const M=Xe[E];for(let O=0;O<9;O++)Ft[O]=F[O];if(Ft[0]-=M,Ft[4]-=M,Ft[8]-=M,!ts(Ft,nt))continue;const W=4*nt[0]*nt[2]-nt[1]*nt[1];W>R&&(R=W,X[0]=nt[0],X[1]=nt[1],X[2]=nt[2],m=!0)}if(!m||R<=1e-12)return!1;X[0]<0&&(X[0]=-X[0],X[1]=-X[1],X[2]=-X[2]);for(let E=0;E<3;E++)Lt[E]=ut[E*3+0]*X[0]+ut[E*3+1]*X[1]+ut[E*3+2]*X[2];const T=X[0],b=X[1],w=X[2],A=Lt[0],P=Lt[1],U=Lt[2],y=4*T*w-b*b;if(y<=1e-12)return!1;const N=(b*P-2*w*A)/y,D=(b*A-2*T*P)/y,B=T*N*N+b*N*D+w*D*D+A*N+P*D+U;if(B>=-1e-12)return!1;const _=-B,L=T+w,C=T-w,k=Math.sqrt(C*C+b*b),I=.5*(L-k),Y=.5*(L+k);if(I<=1e-12||Y<=1e-12)return!1;const V=Math.sqrt(_/I)*l,st=Math.sqrt(_/Y)*l,J=.5*Math.atan2(b,T-w)+Math.PI*.5,mt=r+N*l,jt=a+D*l;if(!Number.isFinite(mt)||!Number.isFinite(jt)||!Number.isFinite(V)||!Number.isFinite(st)||!Number.isFinite(J))return!1;const Yt=h*h,Rt=T*Yt,xt=b*Yt,_t=w*Yt,Ae=A*h-2*Rt*r-xt*a,Re=P*h-xt*r-2*_t*a,_e=U+Rt*r*r+xt*r*a+_t*a*a-A*r*h-P*a*h;return!Number.isFinite(Rt)||!Number.isFinite(xt)||!Number.isFinite(_t)||!Number.isFinite(Ae)||!Number.isFinite(Re)||!Number.isFinite(_e)?!1:(n[Ee]=mt,n[xe]=jt,n[be]=V,n[we]=st,n[vo]=J,n[Mo]=Rt,n[To]=xt,n[Eo]=_t,n[xo]=Ae,n[bo]=Re,n[wo]=_e,!0)}function os(i,t,e,o,n,s){const r=Math.min(o,Xt);let a=0,c=1e9,l=-1e9,h=1e9,f=-1e9;for(let v=0;v<r;v++)if(e[v]){const R=i[v],m=t[v];R<c&&(c=R),R>l&&(l=R),m<h&&(h=m),m>f&&(f=m),dt[v]=1,a++}else dt[v]=0;if(a<10)return!1;const p=.5*(c+l),u=.5*(h+f),d=Math.max(8,.5*(l-c)),g=Math.max(8,.5*(f-h));for(let v=0;v<r;v++){if(!e[v])continue;Math.hypot((i[v]-p)/d,(t[v]-u)/g)<.64&&(dt[v]=.1)}let x=!1;for(let v=0;v<5&&es(i,t,dt,r,pt);v++){const R=pt[Ee],m=pt[xe],T=pt[be],b=pt[we];if(R<4||R>n-4||m<4||m>n-4||T<6||b<6||T>n*.58||b>n*.58||b/Math.max(1,T)<.35)break;s.set(pt),x=!0;const w=s[Mo],A=s[To],P=s[Eo],U=s[xo],y=s[bo],N=s[wo];let D=0;for(let L=0;L<r;L++){if(!e[L])continue;const C=i[L],k=t[L],I=w*C*C+A*C*k+P*k*k+U*C+y*k+N,Y=2*w*C+A*k+U,V=A*C+2*P*k+y,st=Math.hypot(Y,V)+1e-9,J=I/st;qe[L]=J,Jt[D++]=Math.abs(J)}if(D<8)break;Zo(Jt,D);const B=Math.max(.8,1.4826*Ko(Jt,D));let _=0;for(let L=0;L<r;L++){if(!e[L])continue;const C=qe[L],k=C<0?1.8*B:3.5*B,I=C/k;if(Math.abs(I)>=1)dt[L]=0;else{const Y=1-I*I,V=Y*Y;dt[L]=V,_+=V}}if(_<8)break}return x}function ss(i,t,e,o){if(Math.abs(e)<1e-5){o[0]=i,o[1]=t;return}const n=Math.sqrt(Math.max(1e-6,1-e*e)),s=1/Math.max(.2,1+e*t);o[0]=n*i*s,o[1]=(t+e)*s}function ns(i,t,e,o){if(Math.abs(e)<1e-5){o[0]=i,o[1]=t;return}const n=Math.sqrt(Math.max(1e-6,1-e*e)),s=1/Math.max(.2,1-e*t);o[0]=n*i*s,o[1]=(t-e)*s}const it=128,ct=36,qt=256,Fe=new Float32Array(qt),Se=new Float32Array(qt),ye=new Float32Array(qt),Dt=[],he=new Float32Array(ct),fe=new Float32Array(ct),Bt=new Uint8Array(ct),gt=new Float64Array(Fo);function ze(i,t,e,o,n,s,r,a){const c=i>t?i>e?i:e:t>e?t:e,l=i<t?i<e?i:e:t<e?t:e,h=c-l,f=.2126*i+.7152*t+.0722*e;if(f>240&&h<26||l>238)return 0;const p=5;if(a){if(f<10)return 0;const u=i-o,d=t-n,g=e-s,x=Math.max(g-.55*u,.65*g+.35*d-.55*u)-9;return x<=p?0:x<20?x:20}else{if(f>Math.max(210,r*.9)&&h<22)return 0;const u=o-i,d=n-t,g=s-e,x=Math.max(u-g,.75*u+.25*d-g)-9;return x<=p?0:x<20?x:20}}function is(i,t,e,o,n){const s=Math.cos(n),r=Math.sin(n);let a=0;for(let c=0;c<ct;c++){if(!Bt[c])continue;const l=he[c]-i,h=fe[c]-t,f=Math.hypot((s*l+r*h)/e,(-r*l+s*h)/o);Math.abs(f-1)<.07&&a++}return a/ct}function te(i,t,e){const o=Math.floor(i*t),n=Math.max(o+1,Math.floor(i*e)),s=r=>{const a=Dt.slice(o,n).map(c=>r[c]).sort((c,l)=>c-l);return a[a.length>>1]};return[s(Fe),s(Se),s(ye)]}function Ss(i,t=it,e=null){let o=0;const n=(c,l)=>{if(o>=qt||c<0||l<0||c>=t||l>=t)return;const h=(Math.round(l)*t+Math.round(c))*4;Fe[o]=i[h],Se[o]=i[h+1],ye[o]=i[h+2],o++};if(e?.valid){const c=Math.cos(e.phi),l=Math.sin(e.phi);for(let h=0;h<96;h++){const f=h/48*Math.PI,p=e.a*(h<48?1.12:1.22)*Math.cos(f),u=e.b*(h<48?1.12:1.22)*Math.sin(f);n(e.cx+c*p-l*u,e.cy+l*p+c*u)}if(o>=48){Ve(o);const h=ee(i,t,...te(o,0,1));if(h.valid&&h.fitQuality>=.6)return h}o=0}const s=2,r=Math.max(2,Math.floor(t/32));for(let c=s;c<t-s;c+=r)n(c,s),n(c,t-1-s),n(s,c),n(t-1-s,c);Ve(o);let a=ee(i,t,...te(o,0,1));if(a.valid&&a.fitQuality>=.85)return a;for(const[c,l]of[[.7,1],[0,.3]]){const h=ee(i,t,...te(o,c,l));h.valid&&(!a.valid||h.fitQuality>a.fitQuality+.05)&&(a=h)}return a.fitQuality>=.3?a:{...a,valid:!1}}function Ve(i){Dt.length=0;for(let e=0;e<i;e++)Dt.push(e);const t=e=>Fe[e]+2*Se[e]+ye[e];Dt.sort((e,o)=>t(e)-t(o))}function ee(i,t,e,o,n){const s=.2126*e+.7152*o+.0722*n,r=s<85;let a=0,c=0,l=0,h=0,f=0,p=0;for(let _=0;_<t;_+=2){const L=_*t*4;for(let C=0;C<t;C+=2){const k=L+C*4,I=ze(i[k],i[k+1],i[k+2],e,o,n,s,r);I<=0||(a+=I,c+=I*C,l+=I*_,h+=I*C*C,f+=I*_*_,p+=I*C*_)}}if(a<700)return{fitQuality:0,valid:!1,cx:t*.5,cy:t*.5,a:t*.4,b:t*.4,phi:0,aspectRatio:1,tiltWarning:!1,inkStrength:0,bgLum:s,bgR:e,bgG:o,bgB:n};let u=c/a,d=l/a;const g=Math.max(1,h/a-u*u),x=Math.max(1,f/a-d*d),v=p/a-u*d,R=g+x,m=g-x,T=Math.sqrt(m*m+4*v*v),b=Math.max(1,.5*(R+T)),w=Math.max(1,.5*(R-T)),A=2.02;let P=Math.min(t*.49,A*Math.sqrt(b)),U=Math.min(t*.49,A*Math.sqrt(w)),y=.5*Math.atan2(2*v,g-x);const N=Math.min(t*.49,Math.max(P,U)*1.45+6),D=Math.max(6,Math.min(P,U)*.35);Bt.fill(0);for(let _=0;_<ct;_++){const L=_/ct*2*Math.PI,C=Math.cos(L),k=Math.sin(L);let I=0,Y=-1;for(let V=N;V>=D;V-=1){const st=Math.round(u+C*V),J=Math.round(d+k*V);if(st<1||st>=t-1||J<1||J>=t-1){I=0;continue}const mt=(J*t+st)*4;if(ze(i[mt],i[mt+1],i[mt+2],e,o,n,s,r)>0){if(I++,I===2){Y=V+1;break}}else I=0}Y>0&&(he[_]=u+C*Y,fe[_]=d+k*Y,Bt[_]=1)}os(he,fe,Bt,ct,t,gt)&&(u=gt[Ee],d=gt[xe],P=Math.min(t*.49,gt[be]),U=Math.min(t*.49,gt[we]),y=gt[vo]);const B=U/Math.max(1,P);return{fitQuality:is(u,d,P,U,y),valid:P>=t*.14&&U>=t*.1,cx:u,cy:d,a:P,b:U,phi:y,aspectRatio:B,tiltWarning:B<.72,inkStrength:a/(t*t/4),bgLum:s,bgR:e,bgG:o,bgB:n}}const zt=Float64Array.from({length:S},(i,t)=>Math.cos(go(t))),Vt=Float64Array.from({length:S},(i,t)=>Math.sin(go(t))),So=[];{const i=new Map(Lo.map(t=>[t.id,t.pilotSign]));for(let t=0;t<Q;t++)for(let e=0;e<S;e++){const o=Ht(t),n=o*zt[e],s=o*Vt[e],r=i.get(Ke(n,s)),a=Qe(n,s);r&&a>.2&&So.push({row:t,bin:e,w:r*a*o})}}const je=.04,rs=.28,oe=new Float64Array(G),vt=new Float64Array(G),tt=new Float64Array(G),et=new Float64Array(G),ue=new Float64Array(G*2),me=new Float64Array(G*2),rt=new Float64Array(2);function ys(i,t,e,o){const n=Math.cos(i.phi),s=Math.sin(i.phi);for(let r=0;r<Q;r++){const a=Ht(r);for(let c=0;c<S;c++){const l=a*zt[c],h=a*Vt[c],f=(n*l+s*h)*i.a,p=(-s*l+n*h)*i.b,u=i.cy+s*f+n*p;o[r*S+c]=(u/t-.5)*e}}}function as(i,t,e,o){const n=Math.floor(Math.hypot(i,t)/Te*Q);if(n>=Q)return-1;let s=Math.atan2(o*i+e*t,e*i-o*t);return s<0&&(s+=2*Math.PI),n*S+Math.floor(s/(2*Math.PI)*S)%S}function As(i,t,e,o,n){oe.fill(0),vt.fill(0),tt.fill(0),et.fill(0);for(const m of i)for(let T=0;T<G;T++){const b=m.weight[T]>0?1:0;oe[T]+=b*m.signal[T],vt[T]+=b}const s=Math.PI/o,r=i[0].timeMs;for(const m of i){const T=Math.cos(s*(m.timeMs-r)),b=Math.sin(s*(m.timeMs-r));for(let w=0;w<G;w++){if(m.weight[w]<=0)continue;const A=m.signal[w]-oe[w]/vt[w];tt[w]+=A*T,et[w]+=A*b}}const a=i.length*.4;let c=0,l=0;for(let m=0;m<G;m++){if(vt[m]<a){tt[m]=0,et[m]=0;continue}const T=Math.cos(s*t[m]),b=Math.sin(s*t[m]),w=(tt[m]*T-et[m]*b)/vt[m],A=(tt[m]*b+et[m]*T)/vt[m];tt[m]=w,et[m]=A,c+=w*w+A*A,l++}if(l<G*.25||c<=0)return[];const h=2*Math.sqrt(c/l);for(let m=0;m<G;m++){const T=Math.hypot(tt[m],et[m]);T>h&&(tt[m]*=h/T,et[m]*=h/T)}const f=Math.cos(e.phi),p=Math.sin(e.phi),u=Math.min(1,e.aspectRatio),d=u>.985?0:Math.min(rs,.5*Math.sqrt(1-u*u)),g=Math.floor(d/je),x=[];for(let m=-g;m<=g;m++){const T=m*je;cs(T,f,p);const b=new Float64Array(S),w=new Float64Array(S),A=new Float64Array(S);let P=0;for(let y=0;y<S;y++){let N=0,D=0;for(const B of So){const _=B.row*2*S+B.bin+y;N+=B.w*ue[_],D+=B.w*me[_]}b[y]=Math.hypot(N,D),w[y]=N,A[y]=D,P+=b[y]**2}const U=Math.sqrt(P/S)+1e-12;for(let y=0;y<S;y++){const N=b[(y+S-1)%S],D=b[(y+1)%S],B=b[y];if(B<N||B<=D||B<1.8*U)continue;const _=N-2*B+D,L=_<0?Math.max(-.5,Math.min(.5,.5*(N-D)/_)):0,C=-Math.atan2(w[y],A[y])/s;x.push({thetaRad:(y+L)/S*2*Math.PI,projK:T,slotOriginMs:r+C,score:B/U,shift:y})}}x.sort((m,T)=>T.score-m.score);const v=[],R=[];for(const m of x)if(!R.some(b=>{const w=Math.abs(b-m.shift);return Math.min(w,S-w)<=3})&&(R.push(m.shift),v.push({thetaRad:m.thetaRad,projK:m.projK,slotOriginMs:m.slotOriginMs,score:m.score}),v.length>=n))break;return v}function cs(i,t,e){for(let o=0;o<Q;o++){const n=Ht(o);for(let s=0;s<S;s++){let r=o*S+s;if(i!==0){const h=n*zt[s],f=n*Vt[s];ns(t*h+e*f,-e*h+t*f,i,rt),r=as(rt[0],rt[1],t,e)}const a=o*2*S+s,c=r<0?0:tt[r],l=r<0?0:et[r];ue[a]=c,ue[a+S]=c,me[a]=l,me[a+S]=l}}}function Rs(i,t,e={cell:new Int16Array(G),weight:new Float32Array(G)}){const o=Math.cos(t),n=Math.sin(t);for(let s=0;s<Q;s++){const r=Ht(s);for(let a=0;a<S;a++){const c=s*S+a,l=r*zt[a],h=r*Vt[a];ss(o*l+n*h,-n*l+o*h,i.projK,rt);const f=o*rt[0]-n*rt[1],p=n*rt[0]+o*rt[1],u=Qe(f,p,i.thetaRad);e.cell[c]=u>.05?Ke(f,p,i.thetaRad):-1,e.weight[c]=u*r}}return e}function _s(i,t){const e=new Float32Array(yt),o=new Float32Array(yt);for(let n=0;n<G;n++){const s=i.cell[n];s<0||(e[s]+=t[n]*i.weight[n],o[s]+=i.weight[n])}for(const n of At)e[n.id]=o[n.id]>0?e[n.id]/o[n.id]:0;return e}const yo=24e3,Ao=460,de=56,ls=Ao*de,Pt=yo+ls,St=i=>i.toFixed(5),hs=j.map((i,t)=>{const o=`ringField(${j.slice(0,t).reduce((n,s)=>n+s.sectors,0)}, ${i.sectors}, ${St(i.phase)}, theta)`;return t===0?`  m = ${o};`:`  m = mix(m, ${o}, smoothstep(${St(i.rMin-kt)}, ${St(i.rMin+kt)}, r));`}).join(`
`),fs=`#version 300 es
precision highp float;

// Per-particle attributes (100% decoupled from data zones — free 3D fluid motion)
in vec3 aHomePos;   // 3D base coordinate inside/around unit sphere
in vec4 aLife;      // x: phaseOffset (0..1), y: cycleSec (6.5..11.5), z: flowScale, w: streamLagSec
in vec4 aStyle;     // x: baseSize (0.75..2.1), y: opticalWeight, z: glintSeed (-1..1), w: isFilament (0 or 1)

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uReducedMotion;
uniform float uDensityScale; // 1.0 for RGBA16F, 0.22 for scaled RGBA8 fallback
uniform float uMaxPointSize;
uniform float uZoneMod[${yt}];

out float vModT;
out float vDensity;
out float vGlint;
out float vFrontness;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;

// 3-octave non-periodic 3D fluid curl velocity field (macro vortex + mid eddy + caustic swirl)
vec3 fluidVelocity(vec3 p, float t) {
  vec3 q1 = p * 1.95 + vec3(t * 0.13, -t * 0.10, t * 0.08);
  vec3 q2 = p.yzx * 3.41 + vec3(-t * 0.12, t * 0.15, -t * 0.09);
  vec3 q3 = p.zxy * 5.63 + vec3(t * 0.09, t * 0.11, -t * 0.14);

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
  vec3 v3 = vec3(
    sin(q3.z - 0.5) * cos(q3.x + 1.2),
    sin(q3.x + 0.9) * cos(q3.y - 0.6),
    sin(q3.y - 1.4) * cos(q3.z + 0.3)
  );

  // Gently wandering global 3D oceanic drift
  vec3 axis = normalize(vec3(
    0.31 + 0.24 * sin(t * 0.052),
    0.79 + 0.16 * cos(t * 0.039),
    0.52 + 0.20 * sin(t * 0.047 + 1.4)
  ));
  vec3 current = cross(axis, p) * 0.16;

  return (v1 * 0.135 + v2 * 0.064 + v3 * 0.024 + current) * 0.46;
}

// Colour field of one ring: flat inside each cell, smoothly blended at sector borders
float ringField(int offset, int sectors, float phase, float theta) {
  float pos = mod(theta, TWO_PI) / TWO_PI * float(sectors) - phase + float(sectors);
  int s0 = int(floor(pos));
  float m0 = uZoneMod[offset + s0 % sectors];
  float m1 = uZoneMod[offset + (s0 + 1) % sectors];
  return mix(m0, m1, smoothstep(${St(Ot)}, ${St(1-Ot)}, pos - floor(pos)));
}

// Continuous modulation field over the disk; same function as sampleModField() in core/zones.ts
float sampleModField(vec2 uv) {
  float r = length(uv);
  if (r > 1.04) return 0.0;
  float theta = atan(uv.y, uv.x);
  float m = 0.0;
${hs}
  return m * smoothstep(0.0, 0.04, r) * (1.0 - smoothstep(0.95, 1.03, r));
}

void main() {
  float motionScale = uReducedMotion > 0.5 ? 0.0 : 1.0;

  float phaseOffset = aLife.x;
  float cycleSec = aLife.y;
  float flowMul = aLife.z;
  float streamLag = aLife.w;
  float isFilament = aStyle.w;

  // Filaments share a stream clock with per-particle lag (uTime has +12.0s positive offset)
  float effTime = uTime - streamLag * 0.42;
  float age = fract(effTime / cycleSec + phaseOffset);
  float lifeAlpha = motionScale > 0.5 ? sin(age * PI) : 1.0;
  float dt = ((age - 0.5) * cycleSec - streamLag * 0.52) * motionScale * flowMul;

  // Time-evolving 2-step RK2 midpoint advection along 3-octave 3D curl field
  vec3 p = aHomePos;
  if (motionScale > 0.5) {
    float h = dt * 0.5;
    float tMid1 = uTime + h * 0.25;
    vec3 k1 = fluidVelocity(p, uTime);
    vec3 k2 = fluidVelocity(p + k1 * (h * 0.5), tMid1);
    p += k2 * h;

    float tStep2 = uTime + h * 0.5;
    vec3 k3 = fluidVelocity(p, tStep2);
    vec3 k4 = fluidVelocity(p + k3 * (h * 0.5), tStep2 + h * 0.25);
    p += k4 * h;

    // Gentle radial containment: tighter on mist floor (guarantees Ring 0 coverage),
    // looser on filaments so they bunch naturally into Apple-like caustic ridges
    float r3 = length(p);
    float r0 = length(aHomePos);
    if (r3 > 0.001) {
      float pull = mix(0.46, 0.28, isFilament);
      float targetR = mix(r3, r0, pull);
      p *= (targetR / r3);
    }
  }

  // Subtle 3D spherical perspective projection 
  float persp = 1.0 / (3.2 - p.z * 0.44);
  vec2 canonicalUv = p.xy * (3.40 * persp);

  // Negate Y so WebGL clip space (+Y up) matches Canvas 2D / camera (+Y down, clockwise theta)
  vec2 clipPos = vec2(canonicalUv.x, -canonicalUv.y) * 0.70;
  gl_Position = vec4(clipPos, 0.0, 1.0);

  // Evaluate C1-smooth spatial modulation field at the particle's CURRENT 2D position
  float modVal = sampleModField(canonicalUv);
  vModT = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);

  float frontness = clamp(p.z * 0.5 + 0.5, 0.0, 1.0);
  vFrontness = frontness;

  // Calibrated per-grain optical thickness (unclamped in RGBA16F; scaled by uDensityScale on RGBA8)
  float depthFactor = 0.64 + 0.36 * frontness;
  float rawDens = aStyle.y * depthFactor * lifeAlpha * mix(0.36, 0.48, isFilament);
  vDensity = clamp(rawDens, 0.0, 0.68) * uDensityScale;

  // Dynamic view-dependent crystalline sparkle on front-facing micro-grains
  float twinkle = 0.72 + 0.28 * sin(uTime * 2.4 + aLife.x * TWO_PI * 3.0);
  float glintRaw = aStyle.z;
  vGlint = glintRaw > 0.64
    ? ((glintRaw - 0.64) / 0.36) * (0.50 + 0.50 * frontness) * twinkle
    : 0.0;

  // Depth-of-field bokeh: front grains stay crisp micro-sand; back grains soften slightly
  // Clamped strictly within +/-15% of radial zone width to prevent cross-zone optical bleed
  float dofBoost = mix(1.22, 0.92, frontness);
  float maxSpritePx = min(uMaxPointSize, max(3.0, (uCanvasSize / 320.0) * uDpr * 3.4));
  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * dofBoost;
  gl_PointSize = clamp(sizePx, 1.0, maxSpritePx);
}
`,us=`#version 300 es
precision highp float;

in float vModT;
in float vDensity;
in float vGlint;
in float vFrontness;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float dist2 = dot(d, d);
  if (dist2 > 0.25) discard;

  // Crisp powdery crystalline grain in front; slightly softer bokeh disc in back hemisphere
  float innerEdge = mix(0.01, 0.07, vFrontness);
  float falloff = smoothstep(0.25, innerEdge, dist2);
  float dens = vDensity * falloff;

  // Additive optical thickness accumulation (unclamped in RGBA16F):
  // R = State+1 thickness, G = State-1 thickness, B = glint energy, A = total thickness D
  fragColor = vec4(dens * vModT, dens * (1.0 - vModT), dens * vGlint, dens);
}
`,Ye=`#version 300 es
precision highp float;

out vec2 vUv;

void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`,ms=`#version 300 es
precision highp float;

in vec2 vUv;
uniform highp sampler2D uSourceTex;
uniform vec2 uTexelStep;       // (1/w, 0) for H-pass, (0, 1/h) for V-pass
uniform vec2 uFullTexel;       // (1/fboW, 1/fboH) for 4-tap box pre-filter on H-extract pass
uniform float uIsExtractPass;  // 1.0 on H-pass (reads RGBA16F accum), 0.0 on V-pass (reads bloom ping)
uniform float uInvDensityScale;
out vec4 fragColor;

// 9-tap separable Gaussian kernel (effective sigma_q ≈ 1.7 px @ 1/4-res)
const float W0 = 0.227027;
const float W1 = 0.194595;
const float W2 = 0.121622;
const float W3 = 0.054054;
const float W4 = 0.016216;

vec2 sampleScalar(vec2 uv) {
  if (uIsExtractPass > 0.5) {
    // 4-tap 2x2 bilinear box pre-filter across full-res 4x4 footprint to prevent thin-filament aliasing
    vec2 o = uFullTexel;
    vec4 s = 0.25 * (
      texture(uSourceTex, uv + vec2(-o.x, -o.y)) +
      texture(uSourceTex, uv + vec2( o.x, -o.y)) +
      texture(uSourceTex, uv + vec2(-o.x,  o.y)) +
      texture(uSourceTex, uv + vec2( o.x,  o.y))
    );
    // Extract ONLY scalar thickness D and glint energy — never R/G chrominance!
    float D = s.a * uInvDensityScale;
    float glint = s.b * uInvDensityScale;
    float halo = 1.0 - exp(-2.4 * D);
    return vec2(halo, clamp(glint * 0.65, 0.0, 1.0));
  }
  return texture(uSourceTex, uv).rg;
}

void main() {
  vec2 acc = sampleScalar(vUv) * W0;
  acc += (sampleScalar(vUv + uTexelStep * 1.0) + sampleScalar(vUv - uTexelStep * 1.0)) * W1;
  acc += (sampleScalar(vUv + uTexelStep * 2.0) + sampleScalar(vUv - uTexelStep * 2.0)) * W2;
  acc += (sampleScalar(vUv + uTexelStep * 3.0) + sampleScalar(vUv - uTexelStep * 3.0)) * W3;
  acc += (sampleScalar(vUv + uTexelStep * 4.0) + sampleScalar(vUv - uTexelStep * 4.0)) * W4;
  fragColor = vec4(acc.x, acc.y, 0.0, 1.0);
}
`,ds=`#version 300 es
precision highp float;

in vec2 vUv;
uniform highp sampler2D uAccumTex;
uniform highp sampler2D uBloomTex;
uniform float uIsDark;
uniform float uLumAssist;
uniform float uInvDensityScale;
uniform float uBloomReady;
out vec4 fragColor;

// Audited v5.0 MID iso-luminant pair (#83AEFC <-> #2BB9FB, ΔL*=+0.035, ΔY=+0.0005, 99.8% Bayer R+2G)
const vec3 MID_BLUE_1_SRGB  = vec3(${$t[0].toFixed(5)}, ${$t[1].toFixed(5)}, ${$t[2].toFixed(5)});
const vec3 MID_BLUE_2_SRGB  = vec3(${Zt[0].toFixed(5)}, ${Zt[1].toFixed(5)}, ${Zt[2].toFixed(5)});

// Audited v5.0 DEEP iso-luminant pair (#6081F3 <-> #008AF3, ΔL*=-0.010, ΔY=-0.0001, +98.0% Δ(R-G) vs v4.2, 100.0% Bayer R+2G)
const vec3 DEEP_BLUE_1_SRGB = vec3(${Kt[0].toFixed(5)}, ${Kt[1].toFixed(5)}, ${Kt[2].toFixed(5)});
const vec3 DEEP_BLUE_2_SRGB = vec3(${Qt[0].toFixed(5)}, ${Qt[1].toFixed(5)}, ${Qt[2].toFixed(5)});

// Carrier-neutral Apple Sky-Blue tint for luminance-only atmospheric halo (zero modulation bleed)
const vec3 NEUTRAL_HALO_LIN = vec3(0.115, 0.455, 0.968);

vec3 srgbToLinear(vec3 c) {
  vec3 low = c / 12.92;
  vec3 high = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(low, high, step(vec3(0.04045), c));
}

vec3 linearToSrgb(vec3 l) {
  vec3 c = clamp(l, 0.0, 1.0);
  vec3 low = c * 12.92;
  vec3 high = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), c));
}

void main() {
  vec4 acc = texture(uAccumTex, vUv) * uInvDensityScale;
  vec2 bloom = uBloomReady > 0.5 ? texture(uBloomTex, vUv).rg : vec2(0.0);
  float D = acc.a;

  vec3 mid1Lin  = srgbToLinear(MID_BLUE_1_SRGB);
  vec3 mid2Lin  = srgbToLinear(MID_BLUE_2_SRGB);
  vec3 deep1Lin = srgbToLinear(DEEP_BLUE_1_SRGB);
  vec3 deep2Lin = srgbToLinear(DEEP_BLUE_2_SRGB);

  if (D < 0.002 && bloom.x < 0.002 && bloom.y < 0.002) {
    fragColor = uIsDark > 0.5 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(1.0, 1.0, 1.0, 1.0);
    return;
  }

  // Exact unclamped density-weighted modulation t in [0, 1]
  float wSum = acc.r + acc.g;
  float t = wSum > 0.0001 ? clamp(acc.r / wSum, 0.0, 1.0) : 0.5;
  float modSigned = t * 2.0 - 1.0;
  float glint = clamp(acc.b / max(D, 0.001), 0.0, 1.0);

  // HDR Beer-Lambert optical coverage & caustic filament richness (exploits unclamped RGBA16F D > 1.0!)
  float cov = 1.0 - exp(-3.85 * D);
  float rich = smoothstep(0.16, 1.25, D);
  float crest = smoothstep(0.85, 2.20, D);

  vec3 colLin;
  if (uIsDark > 0.5) {
    // Dark mode (#000000 OLED): deep cobalt mist -> luminous sky-blue caustic crests + soft-knee glow
    vec3 deepCol = mix(deep2Lin, deep1Lin, t);
    vec3 midCol  = mix(mid2Lin, mid1Lin, t);
    vec3 sandCol = mix(deepCol, midCol, 0.22 + 0.78 * rich);
    // Subtle core luminance lift on dense caustic ridges (soft-knee compressed)
    sandCol *= (1.0 + 0.35 * crest);
    sandCol = mix(sandCol, vec3(0.58, 0.86, 1.0), glint * 0.28 * (1.0 - 0.45 * rich));
    sandCol *= (1.0 + modSigned * uLumAssist);

    // Luminance-only atmospheric halo (tightened interior mask preserves DEEP ridge chroma)
    vec3 haloLin = NEUTRAL_HALO_LIN * (bloom.x * 0.14 + bloom.y * 0.18);
    vec3 rawLin = sandCol * cov + haloLin * (1.0 - cov * 0.85);
    // Luminance-based Reinhard soft-knee preserves exact R:G:B chromaticity & iso-luminance
    float Y = dot(rawLin, vec3(0.2126, 0.7152, 0.0722));
    colLin = rawLin / (1.0 + Y * 0.22);
  } else {
    // Light mode (#FFFFFF): airy translucent ice-blue mist + crisp deep-cobalt caustic sand crests
    vec3 midCol  = mix(mid2Lin, mid1Lin, t);
    vec3 deepCol = mix(deep2Lin, deep1Lin, t);
    vec3 sandCol = mix(midCol, deepCol, rich);
    // Extra deep cobalt pigment richness on overlapping caustic ridges (D > 0.85)
    sandCol = mix(sandCol, deepCol * 0.82, crest * 0.45);
    sandCol = mix(sandCol, vec3(0.70, 0.88, 1.0), glint * 0.20 * (1.0 - 0.65 * rich));
    sandCol *= (1.0 + modSigned * uLumAssist);

    // Ultra-delicate carrier-neutral atmospheric tint on outer halo only (zero interior chroma bleed)
    vec3 baseBg = mix(vec3(1.0), NEUTRAL_HALO_LIN, bloom.x * 0.045 * (1.0 - cov));
    colLin = mix(baseBg, sandCol, cov);
  }

  fragColor = vec4(linearToSrgb(colLin), 1.0);
}
`;function $e(i,t,e){const o=i.createShader(t);if(!o)throw new Error("Failed to create WebGL shader");if(i.shaderSource(o,e),i.compileShader(o),!i.getShaderParameter(o,i.COMPILE_STATUS)){const n=i.getShaderInfoLog(o);throw i.deleteShader(o),new Error(`Shader compile error: ${n}`)}return o}function se(i,t,e){const o=$e(i,i.VERTEX_SHADER,t),n=$e(i,i.FRAGMENT_SHADER,e),s=i.createProgram();if(!s)throw i.deleteShader(o),i.deleteShader(n),new Error("Failed to create WebGL program");i.attachShader(s,o),i.attachShader(s,n),i.linkProgram(s);const r=i.getProgramParameter(s,i.LINK_STATUS),a=r?null:i.getProgramInfoLog(s);if(i.detachShader(s,o),i.detachShader(s,n),i.deleteShader(o),i.deleteShader(n),!r)throw i.deleteProgram(s),new Error(`Program link error: ${a}`);return s}function ps(i){let t=i>>>0;return()=>{t=t+1831565813>>>0;let e=Math.imul(t^t>>>15,1|t);return e=e+Math.imul(e^e>>>7,61|e)^e,((e^e>>>14)>>>0)/4294967296}}class Cs{canvas;gl;accumProgram;bloomProgram;compositeProgram;vao;quadVao;buffers=[];fbo;fboTex;bloomFboA;bloomTexA;bloomFboB;bloomTexB;fboWidth=0;fboHeight=0;bloomWidth=0;bloomHeight=0;useHalfFloatFbo=!1;bloomReady=!1;densityScale=1;maxPointSize=64;loggedFallbackWarn=!1;accumUniforms;bloomUniforms;compositeUniforms;message=null;options;zoneMod=new Float32Array(yt);rafId=null;startTimeMs=0;contextLost=!1;wasRunningBeforeLoss=!1;lastOnFrame;resizeObserver=null;needsResize=!0;onContextLostBound;onContextRestoredBound;onWindowResizeBound;constructor(t,e={}){this.canvas=t;const o=t.getContext("webgl2",{alpha:!0,antialias:!0,premultipliedAlpha:!0,preserveDrawingBuffer:!0});if(!o)throw new Error("WebGL2 is not supported in this browser.");this.gl=o,"drawingBufferColorSpace"in o&&(o.drawingBufferColorSpace="srgb"),this.options={theme:e.theme??"light",chromaDepth:e.chromaDepth??1,lumAssist:e.lumAssist??0,slotDurationMs:e.slotDurationMs??Je,reducedMotion:e.reducedMotion??!1},this.onContextLostBound=n=>{n.preventDefault(),this.contextLost=!0,this.wasRunningBeforeLoss=this.rafId!==null,this.stop()},this.onContextRestoredBound=()=>{this.contextLost=!1,this.fboWidth=0,this.fboHeight=0,this.initGpuResources(),this.needsResize=!0,this.resize(),this.wasRunningBeforeLoss&&this.start(this.lastOnFrame)},this.onWindowResizeBound=()=>{this.needsResize=!0},this.canvas.addEventListener("webglcontextlost",this.onContextLostBound,!1),this.canvas.addEventListener("webglcontextrestored",this.onContextRestoredBound,!1),window.addEventListener("resize",this.onWindowResizeBound,{passive:!0}),typeof ResizeObserver<"u"&&(this.resizeObserver=new ResizeObserver(()=>{this.needsResize=!0}),this.resizeObserver.observe(this.canvas)),this.initGpuResources(),this.resize()}initGpuResources(){const t=this.gl;this.useHalfFloatFbo=!!(t.getExtension("EXT_color_buffer_float")||t.getExtension("EXT_color_buffer_half_float"));const e=t.getParameter(t.ALIASED_POINT_SIZE_RANGE);this.maxPointSize=e&&e.length>=2&&e[1]>=4?e[1]:64,this.accumProgram=se(t,fs,us),this.bloomProgram=se(t,Ye,ms),this.compositeProgram=se(t,Ye,ds),this.accumUniforms={uTime:t.getUniformLocation(this.accumProgram,"uTime"),uDpr:t.getUniformLocation(this.accumProgram,"uDpr"),uCanvasSize:t.getUniformLocation(this.accumProgram,"uCanvasSize"),uChromaDepth:t.getUniformLocation(this.accumProgram,"uChromaDepth"),uReducedMotion:t.getUniformLocation(this.accumProgram,"uReducedMotion"),uDensityScale:t.getUniformLocation(this.accumProgram,"uDensityScale"),uMaxPointSize:t.getUniformLocation(this.accumProgram,"uMaxPointSize"),uZoneMod:t.getUniformLocation(this.accumProgram,"uZoneMod")},this.bloomUniforms={uSourceTex:t.getUniformLocation(this.bloomProgram,"uSourceTex"),uTexelStep:t.getUniformLocation(this.bloomProgram,"uTexelStep"),uFullTexel:t.getUniformLocation(this.bloomProgram,"uFullTexel"),uIsExtractPass:t.getUniformLocation(this.bloomProgram,"uIsExtractPass"),uInvDensityScale:t.getUniformLocation(this.bloomProgram,"uInvDensityScale")},this.compositeUniforms={uAccumTex:t.getUniformLocation(this.compositeProgram,"uAccumTex"),uBloomTex:t.getUniformLocation(this.compositeProgram,"uBloomTex"),uIsDark:t.getUniformLocation(this.compositeProgram,"uIsDark"),uLumAssist:t.getUniformLocation(this.compositeProgram,"uLumAssist"),uInvDensityScale:t.getUniformLocation(this.compositeProgram,"uInvDensityScale"),uBloomReady:t.getUniformLocation(this.compositeProgram,"uBloomReady")};const o=t.createFramebuffer(),n=t.createTexture(),s=t.createFramebuffer(),r=t.createTexture(),a=t.createFramebuffer(),c=t.createTexture(),l=t.createVertexArray();if(!o||!n||!s||!r||!a||!c||!l)throw new Error("Failed to initialize optical accumulation FBOs");this.fbo=o,this.fboTex=n,this.bloomFboA=s,this.bloomTexA=r,this.bloomFboB=a,this.bloomTexB=c,this.quadVao=l,this.buffers=[],this.vao=this.createGeometry()}allocateBloomTarget(t,e,o,n){const s=this.gl;return s.bindTexture(s.TEXTURE_2D,e),s.texImage2D(s.TEXTURE_2D,0,s.RGBA8,o,n,0,s.RGBA,s.UNSIGNED_BYTE,null),s.texParameteri(s.TEXTURE_2D,s.TEXTURE_MIN_FILTER,s.LINEAR),s.texParameteri(s.TEXTURE_2D,s.TEXTURE_MAG_FILTER,s.LINEAR),s.texParameteri(s.TEXTURE_2D,s.TEXTURE_WRAP_S,s.CLAMP_TO_EDGE),s.texParameteri(s.TEXTURE_2D,s.TEXTURE_WRAP_T,s.CLAMP_TO_EDGE),s.bindFramebuffer(s.FRAMEBUFFER,t),s.framebufferTexture2D(s.FRAMEBUFFER,s.COLOR_ATTACHMENT0,s.TEXTURE_2D,e,0),s.checkFramebufferStatus(s.FRAMEBUFFER)===s.FRAMEBUFFER_COMPLETE}allocateFbo(t,e){const o=this.gl;if(this.fboWidth===t&&this.fboHeight===e)return;this.fboWidth=t,this.fboHeight=e,o.bindTexture(o.TEXTURE_2D,this.fboTex),o.texParameteri(o.TEXTURE_2D,o.TEXTURE_MIN_FILTER,o.LINEAR),o.texParameteri(o.TEXTURE_2D,o.TEXTURE_MAG_FILTER,o.LINEAR),o.texParameteri(o.TEXTURE_2D,o.TEXTURE_WRAP_S,o.CLAMP_TO_EDGE),o.texParameteri(o.TEXTURE_2D,o.TEXTURE_WRAP_T,o.CLAMP_TO_EDGE);let n=!1;this.useHalfFloatFbo&&(o.texImage2D(o.TEXTURE_2D,0,o.RGBA16F,t,e,0,o.RGBA,o.HALF_FLOAT,null),o.bindFramebuffer(o.FRAMEBUFFER,this.fbo),o.framebufferTexture2D(o.FRAMEBUFFER,o.COLOR_ATTACHMENT0,o.TEXTURE_2D,this.fboTex,0),n=o.checkFramebufferStatus(o.FRAMEBUFFER)===o.FRAMEBUFFER_COMPLETE),n?this.densityScale=1:(this.useHalfFloatFbo=!1,this.densityScale=.22,this.loggedFallbackWarn||(this.loggedFallbackWarn=!0,console.warn("[ParticleOrbRenderer] RGBA16F FBO unavailable; falling back to 0.22x-scaled RGBA8.")),o.texImage2D(o.TEXTURE_2D,0,o.RGBA8,t,e,0,o.RGBA,o.UNSIGNED_BYTE,null),o.bindFramebuffer(o.FRAMEBUFFER,this.fbo),o.framebufferTexture2D(o.FRAMEBUFFER,o.COLOR_ATTACHMENT0,o.TEXTURE_2D,this.fboTex,0),o.checkFramebufferStatus(o.FRAMEBUFFER)!==o.FRAMEBUFFER_COMPLETE&&console.error("[ParticleOrbRenderer] Fallback RGBA8 FBO incomplete.")),this.bloomWidth=Math.max(32,Math.round(t*.25)),this.bloomHeight=Math.max(32,Math.round(e*.25));const s=this.allocateBloomTarget(this.bloomFboA,this.bloomTexA,this.bloomWidth,this.bloomHeight),r=this.allocateBloomTarget(this.bloomFboB,this.bloomTexB,this.bloomWidth,this.bloomHeight);this.bloomReady=s&&r,o.bindFramebuffer(o.FRAMEBUFFER,null),o.bindTexture(o.TEXTURE_2D,null)}createGeometry(){const t=this.gl,e=ps(20270102),o=new Float32Array(Pt*3),n=new Float32Array(Pt*4),s=new Float32Array(Pt*4);let r=0;for(let l=0;l<yo;l++){const h=e(),f=2*e()-1,p=Math.sqrt(Math.max(0,1-f*f)),u=e()*2*Math.PI;let d,g,x;if(h<.78){d=Math.pow(e(),.4)*.96;const v=e()<.12;x=v?1.65+e()*.45:1+e()*.9,g=v?.96:.48+e()*.34}else if(h<.88)d=.7+e()*.26,x=1.04+e()*.84,g=.5+e()*.32;else{const v=Math.pow(e(),1.75);d=.9+v*.26,x=.75+e()*.75,g=(1-v*.88)*(.16+e()*.3)}o[r*3+0]=d*p*Math.cos(u),o[r*3+1]=d*p*Math.sin(u),o[r*3+2]=d*f,n[r*4+0]=e(),n[r*4+1]=6.5+e()*4.8,n[r*4+2]=.75+e()*.48,n[r*4+3]=0,s[r*4+0]=x,s[r*4+1]=g,s[r*4+2]=(e()-.34)*1.6,s[r*4+3]=0,r++}for(let l=0;l<Ao;l++){const h=2*e()-1,f=Math.sqrt(Math.max(0,1-h*h)),p=e()*2*Math.PI,u=.14+Math.pow(e(),.56)*.83,d=u*f*Math.cos(p),g=u*f*Math.sin(p),x=u*h,v=e(),R=7.2+e()*4.4,m=.88+e()*.4;for(let T=0;T<de;T++){const b=T/(de-1),w=Math.sin(b*Math.PI),A=.02+.03*(1-w);o[r*3+0]=d+(e()-.5)*A*2,o[r*3+1]=g+(e()-.5)*A*2,o[r*3+2]=x+(e()-.5)*A*2,n[r*4+0]=v,n[r*4+1]=R,n[r*4+2]=m,n[r*4+3]=(b-.5)*2.25,s[r*4+0]=1+e()*.98,s[r*4+1]=(.56+.56*w)*(.8+e()*.34),s[r*4+2]=(e()-.4)*1.45,s[r*4+3]=1,r++}}const a=t.createVertexArray();if(!a)throw new Error("Failed to create VAO");t.bindVertexArray(a);const c=(l,h,f)=>{const p=t.getAttribLocation(this.accumProgram,l);if(p<0)return;const u=t.createBuffer();if(!u)throw new Error("Failed to create VBO");this.buffers.push(u),t.bindBuffer(t.ARRAY_BUFFER,u),t.bufferData(t.ARRAY_BUFFER,h,t.STATIC_DRAW),t.enableVertexAttribArray(p),t.vertexAttribPointer(p,f,t.FLOAT,!1,0,0)};return c("aHomePos",o,3),c("aLife",n,4),c("aStyle",s,4),t.bindVertexArray(null),a}resize(){if(this.contextLost)return;const t=Math.min(2,window.devicePixelRatio||1),e=this.canvas.getBoundingClientRect(),o=Math.max(160,Math.round(e.width||340)),n=Math.round(o*t);(this.canvas.width!==n||this.canvas.height!==n)&&(this.canvas.width=n,this.canvas.height=n),this.allocateFbo(n,n),this.gl.viewport(0,0,n,n),this.needsResize=!1}setMessage(t){this.message=t}setOptions(t){this.options={...this.options,...t}}getCurrentSlot(t){const e=this.message?.slotStates.length??0;return e===0?0:(Math.floor(t/this.options.slotDurationMs)%e+e)%e}renderAt(t){if(this.contextLost)return;this.needsResize&&this.resize();const e=this.gl;this.message?Io(this.message.slotStates,t,this.options.slotDurationMs,this.options.rampMs??to,this.zoneMod):this.zoneMod.fill(0);const o=this.options.theme==="dark",n=Math.min(2,window.devicePixelRatio||1),s=this.canvas.width/n,r=1/this.densityScale;e.bindFramebuffer(e.FRAMEBUFFER,this.fbo),e.viewport(0,0,this.fboWidth,this.fboHeight),e.clearColor(0,0,0,0),e.clear(e.COLOR_BUFFER_BIT),e.enable(e.BLEND),e.blendFunc(e.ONE,e.ONE),e.useProgram(this.accumProgram),e.bindVertexArray(this.vao);const a=((t-this.startTimeMs)*.001%86400+86400)%86400+12;e.uniform1f(this.accumUniforms.uTime,a),e.uniform1f(this.accumUniforms.uDpr,n),e.uniform1f(this.accumUniforms.uCanvasSize,s),e.uniform1f(this.accumUniforms.uChromaDepth,this.options.chromaDepth),e.uniform1f(this.accumUniforms.uReducedMotion,this.options.reducedMotion?1:0),e.uniform1f(this.accumUniforms.uDensityScale,this.densityScale),e.uniform1f(this.accumUniforms.uMaxPointSize,this.maxPointSize),e.uniform1fv(this.accumUniforms.uZoneMod,this.zoneMod),e.drawArrays(e.POINTS,0,Pt),e.disable(e.BLEND),e.bindVertexArray(this.quadVao),this.bloomReady&&(e.useProgram(this.bloomProgram),e.bindFramebuffer(e.FRAMEBUFFER,this.bloomFboA),e.viewport(0,0,this.bloomWidth,this.bloomHeight),e.activeTexture(e.TEXTURE0),e.bindTexture(e.TEXTURE_2D,this.fboTex),e.uniform1i(this.bloomUniforms.uSourceTex,0),e.uniform2f(this.bloomUniforms.uTexelStep,1/this.bloomWidth,0),e.uniform2f(this.bloomUniforms.uFullTexel,1/this.fboWidth,1/this.fboHeight),e.uniform1f(this.bloomUniforms.uIsExtractPass,1),e.uniform1f(this.bloomUniforms.uInvDensityScale,r),e.drawArrays(e.TRIANGLES,0,3),e.bindFramebuffer(e.FRAMEBUFFER,this.bloomFboB),e.viewport(0,0,this.bloomWidth,this.bloomHeight),e.bindTexture(e.TEXTURE_2D,this.bloomTexA),e.uniform2f(this.bloomUniforms.uTexelStep,0,1/this.bloomHeight),e.uniform1f(this.bloomUniforms.uIsExtractPass,0),e.drawArrays(e.TRIANGLES,0,3)),e.bindFramebuffer(e.FRAMEBUFFER,null),e.viewport(0,0,this.canvas.width,this.canvas.height),e.useProgram(this.compositeProgram),e.activeTexture(e.TEXTURE0),e.bindTexture(e.TEXTURE_2D,this.fboTex),e.uniform1i(this.compositeUniforms.uAccumTex,0),e.activeTexture(e.TEXTURE1),e.bindTexture(e.TEXTURE_2D,this.bloomTexB),e.uniform1i(this.compositeUniforms.uBloomTex,1),e.uniform1f(this.compositeUniforms.uIsDark,o?1:0),e.uniform1f(this.compositeUniforms.uLumAssist,this.options.lumAssist),e.uniform1f(this.compositeUniforms.uInvDensityScale,r),e.uniform1f(this.compositeUniforms.uBloomReady,this.bloomReady?1:0),e.drawArrays(e.TRIANGLES,0,3),e.activeTexture(e.TEXTURE1),e.bindTexture(e.TEXTURE_2D,null),e.activeTexture(e.TEXTURE0),e.bindTexture(e.TEXTURE_2D,null),e.bindVertexArray(null)}start(t){if(this.lastOnFrame=t,this.rafId!==null||this.contextLost)return;this.startTimeMs===0&&(this.startTimeMs=performance.now());const e=o=>{this.renderAt(o),t&&t(o),this.rafId=requestAnimationFrame(e)};this.rafId=requestAnimationFrame(e)}stop(){this.rafId!==null&&(cancelAnimationFrame(this.rafId),this.rafId=null)}destroy(){this.stop(),this.resizeObserver?.disconnect(),this.resizeObserver=null,this.canvas.removeEventListener("webglcontextlost",this.onContextLostBound),this.canvas.removeEventListener("webglcontextrestored",this.onContextRestoredBound),window.removeEventListener("resize",this.onWindowResizeBound);const t=this.gl;if(!t.isContextLost()){for(const e of this.buffers)t.deleteBuffer(e);this.buffers=[],t.deleteVertexArray(this.vao),t.deleteVertexArray(this.quadVao),t.deleteTexture(this.fboTex),t.deleteTexture(this.bloomTexA),t.deleteTexture(this.bloomTexB),t.deleteFramebuffer(this.fbo),t.deleteFramebuffer(this.bloomFboA),t.deleteFramebuffer(this.bloomFboB),t.deleteProgram(this.accumProgram),t.deleteProgram(this.bloomProgram),t.deleteProgram(this.compositeProgram)}}}const gs=`#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`,vs=`#version 300 es
precision highp float;
in vec2 vUv;
uniform highp sampler2D uVideo;
uniform vec4 uCrop;      // x, y, width, height in video UV
uniform vec2 uCell;      // size of one output pixel in video UV
uniform int uTaps;       // taps per axis
out vec4 fragColor;

vec3 toLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
vec3 toSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, 1e-6), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 center = uCrop.xy + vUv * uCrop.zw;
  vec3 sum = vec3(0.0);
  float n = float(uTaps);
  for (int j = 0; j < uTaps; j++) {
    for (int i = 0; i < uTaps; i++) {
      vec2 offset = (vec2(float(i), float(j)) + 0.5) / n - 0.5;
      sum += toLinear(texture(uVideo, center + offset * uCell).rgb);
    }
  }
  fragColor = vec4(toSrgb(sum / (n * n)), 1.0);
}
`,Ms=6;function Ze(i,t,e){const o=i.createShader(t);if(i.shaderSource(o,e),i.compileShader(o),!i.getShaderParameter(o,i.COMPILE_STATUS))throw new Error(`crop shader: ${i.getShaderInfoLog(o)}`);return o}class Ts{constructor(t){this.size=t;const e=this.canvas.getContext("webgl2",{alpha:!1,antialias:!1,depth:!1,stencil:!1,powerPreference:"high-performance"});if(!e)throw new Error("WebGL2 is unavailable");this.gl=e,this.canvas.addEventListener("webglcontextlost",o=>{o.preventDefault(),this.lost=!0}),this.canvas.addEventListener("webglcontextrestored",()=>{try{this.init(),this.lost=!1}catch{}}),this.init()}canvas=document.createElement("canvas");gl;video=null;target=null;lost=!1;locate;init(){const{gl:t,size:e}=this,o=t.createProgram();if(t.attachShader(o,Ze(t,t.VERTEX_SHADER,gs)),t.attachShader(o,Ze(t,t.FRAGMENT_SHADER,vs)),t.linkProgram(o),!t.getProgramParameter(o,t.LINK_STATUS))throw new Error(`crop program: ${t.getProgramInfoLog(o)}`);const n=new Map;this.locate=a=>(n.has(a)||n.set(a,t.getUniformLocation(o,a)),n.get(a));const s=a=>{const c=t.createTexture();return t.bindTexture(t.TEXTURE_2D,c),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MIN_FILTER,a),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MAG_FILTER,a),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_WRAP_S,t.CLAMP_TO_EDGE),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_WRAP_T,t.CLAMP_TO_EDGE),c},r=s(t.NEAREST);if(t.texImage2D(t.TEXTURE_2D,0,t.RGBA8,e,e,0,t.RGBA,t.UNSIGNED_BYTE,null),this.target=t.createFramebuffer(),t.bindFramebuffer(t.FRAMEBUFFER,this.target),t.framebufferTexture2D(t.FRAMEBUFFER,t.COLOR_ATTACHMENT0,t.TEXTURE_2D,r,0),t.checkFramebufferStatus(t.FRAMEBUFFER)!==t.FRAMEBUFFER_COMPLETE)throw new Error("crop framebuffer is incomplete");this.video=s(t.LINEAR),t.bindVertexArray(t.createVertexArray()),t.useProgram(o),t.uniform1i(this.locate("uVideo"),0),t.viewport(0,0,e,e)}capture(t){const{gl:e,size:o}=this,{videoWidth:n,videoHeight:s}=t;if(this.lost||e.isContextLost()||n===0||s===0)return null;e.bindTexture(e.TEXTURE_2D,this.video),e.texImage2D(e.TEXTURE_2D,0,e.RGBA,e.RGBA,e.UNSIGNED_BYTE,t);const r=Math.min(n,s);e.uniform4f(this.locate("uCrop"),(n-r)/2/n,(s-r)/2/s,r/n,r/s),e.uniform2f(this.locate("uCell"),r/n/o,r/s/o);const a=Math.ceil(r/o/2);e.uniform1i(this.locate("uTaps"),Math.max(1,Math.min(Ms,a))),e.drawArrays(e.TRIANGLES,0,3);const c=new Uint8ClampedArray(o*o*4);return e.readPixels(0,0,o,o,e.RGBA,e.UNSIGNED_BYTE,c),e.isContextLost()?null:c}destroy(){this.lost=!0,this.gl.getExtension("WEBGL_lose_context")?.loseContext()}}class Ls{video;callbacks;roiCanvas;roiCtx;stream=null;worker=null;gpuCropper=null;lastPresentedFrames=-1;rvfcId=null;rafId=null;busy=!1;active=!1;completed=!1;usedGpuCrop=!1;lastCaptureMs=0;lastWorkerMs=void 0;lastCaptureSource="rAF";lastFrameTimeMs=0;lastFrameIntervalMs=0;droppedFrameBursts=0;diagWindowStart=0;windowFrameCount=0;windowSlotCount=0;measuredFps=0;measuredSlotsPerSec=0;totalFrames=0;totalSlots=0;streamInfo=null;handlePageHide=()=>{this.active&&this.stop()};constructor(t,e){this.video=t,this.callbacks=e,this.roiCanvas=document.createElement("canvas"),this.roiCanvas.width=it,this.roiCanvas.height=it,this.roiCtx=this.roiCanvas.getContext("2d",{willReadFrequently:!0}),this.roiCtx.imageSmoothingQuality="high",window.addEventListener("pagehide",this.handlePageHide)}isActive(){return this.active}isCompleted(){return this.completed}setCompleted(t){this.completed=t}getStreamInfo(){return this.streamInfo}startWorker(){this.worker?.terminate();const t=new Worker(new URL(""+new URL("worker-RLvdHMsH.js",import.meta.url).href,import.meta.url),{type:"module"});this.worker=t,this.busy=!1,this.completed=!1,t.onmessage=e=>{t===this.worker&&(this.busy=!1,this.lastWorkerMs=e.data.workerMs,this.handleTelemetry(e.data.telemetry))}}post(t,e=[]){this.worker?.postMessage(t,e)}async start(){try{if(this.startWorker(),!this.gpuCropper)try{this.gpuCropper=new Ts(it)}catch{this.gpuCropper=null}this.stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"},width:{ideal:1280},height:{ideal:720},frameRate:{ideal:60,min:24}},audio:!1});const t=this.stream.getVideoTracks()[0];if(t&&typeof t.applyConstraints=="function")try{await t.applyConstraints({advanced:[{focusMode:"continuous",exposureMode:"continuous"}]})}catch{}this.video.srcObject=this.stream,await this.video.play(),this.resetCounters(),this.active=!0;const e=t?.getSettings?.()??{};this.streamInfo={videoWidth:this.video.videoWidth||e.width||0,videoHeight:this.video.videoHeight||e.height||0,frameRate:typeof e.frameRate=="number"?e.frameRate:null,facingMode:typeof e.facingMode=="string"?e.facingMode:null,focusMode:typeof e.focusMode=="string"?e.focusMode:null,exposureMode:typeof e.exposureMode=="string"?e.exposureMode:null,whiteBalanceMode:typeof e.whiteBalanceMode=="string"?e.whiteBalanceMode:null,gpuCropAvailable:this.gpuCropper!==null,rvfcSupported:"requestVideoFrameCallback"in HTMLVideoElement.prototype,trackLabel:t?.label||""},this.callbacks.onStart?.(this.streamInfo),this.scheduleNextVideoFrame()}catch(t){this.stream?.getTracks().forEach(e=>e.stop()),this.stream=null,this.video.srcObject=null,this.worker?.terminate(),this.worker=null,this.active=!1,this.callbacks.onError?.(t)}}stop(){this.active=!1,this.busy=!1,this.completed=!1,this.rvfcId!==null&&"cancelVideoFrameCallback"in HTMLVideoElement.prototype&&(this.video.cancelVideoFrameCallback(this.rvfcId),this.rvfcId=null),this.rafId!==null&&(cancelAnimationFrame(this.rafId),this.rafId=null),this.stream?.getTracks().forEach(t=>t.stop()),this.stream=null,this.video.srcObject=null,this.worker?.terminate(),this.worker=null,this.gpuCropper?.destroy(),this.gpuCropper=null,this.streamInfo=null,this.resetCounters(),this.callbacks.onStop?.()}reset(){this.completed=!1,this.resetCounters(),this.post({type:"reset"})}destroy(){window.removeEventListener("pagehide",this.handlePageHide),this.stop()}resetCounters(){this.lastPresentedFrames=-1,this.diagWindowStart=0,this.windowFrameCount=0,this.windowSlotCount=0,this.measuredFps=0,this.measuredSlotsPerSec=0,this.totalFrames=0,this.totalSlots=0,this.droppedFrameBursts=0,this.lastFrameTimeMs=0,this.lastFrameIntervalMs=0,this.usedGpuCrop=!1,this.lastCaptureMs=0,this.lastWorkerMs=void 0}handleTelemetry(t){const e=performance.now();this.diagWindowStart===0&&(this.diagWindowStart=e),this.windowFrameCount++,this.totalFrames++,t.slotFired&&(this.windowSlotCount++,this.totalSlots++);const o=e-this.diagWindowStart;o>=1e3&&(this.measuredFps=this.windowFrameCount*1e3/o,this.measuredSlotsPerSec=this.windowSlotCount*1e3/o,this.diagWindowStart=e,this.windowFrameCount=0,this.windowSlotCount=0),t.receiver.complete&&t.receiver.text!==null&&(this.completed=!0),this.callbacks.onTelemetry(t,{measuredFps:this.measuredFps,measuredSlotsPerSec:this.measuredSlotsPerSec,usedGpuCrop:this.usedGpuCrop,droppedFrameBursts:this.droppedFrameBursts,frameIntervalMs:this.lastFrameIntervalMs,captureSource:this.lastCaptureSource,totalFrames:this.totalFrames,totalSlots:this.totalSlots,captureMs:this.lastCaptureMs,workerMs:this.lastWorkerMs})}scheduleNextVideoFrame(){this.active&&("requestVideoFrameCallback"in HTMLVideoElement.prototype?(this.lastCaptureSource="rVFC",this.rvfcId=this.video.requestVideoFrameCallback((t,e)=>{this.rvfcId=null,this.captureAndDispatchFrame(t,e)})):(this.lastCaptureSource="rAF",this.rafId=requestAnimationFrame(t=>{this.rafId=null,this.captureAndDispatchFrame(t)})))}captureAndDispatchFrame(t,e){if(!this.active||!this.worker)return;const o=e?.captureTime&&e.captureTime>0?e.captureTime:e?.presentationTime&&e.presentationTime>0?e.presentationTime:t;if(this.lastFrameTimeMs>0){const n=o-this.lastFrameTimeMs;n>0&&n<2e3&&(this.lastFrameIntervalMs=n)}if(this.lastFrameTimeMs=o,e?.presentedFrames!==void 0&&(this.lastPresentedFrames>=0&&e.presentedFrames-this.lastPresentedFrames>2&&this.droppedFrameBursts++,this.lastPresentedFrames=e.presentedFrames),!this.completed&&!this.busy&&this.video.readyState>=2&&this.video.videoWidth>0){const n=performance.now(),s=this.gpuCropper?.capture(this.video)??null,r=s?s.buffer:this.captureWithCanvas();this.usedGpuCrop=s!==null,this.lastCaptureMs=performance.now()-n,this.busy=!0,this.post({type:"frame",buffer:r,timeMs:o},[r])}this.scheduleNextVideoFrame()}captureWithCanvas(){const{videoWidth:t,videoHeight:e}=this.video,o=Math.min(t,e);return this.roiCtx.drawImage(this.video,(t-o)/2,(e-o)/2,o,o,0,0,it,it),this.roiCtx.getImageData(0,0,it,it).data.buffer}}export{$t as C,at as D,G as P,it as R,Po as S,yt as T,zo as W,At as Z,Lo as a,Co as b,Ut as c,ws as d,As as e,Ss as f,Rs as g,_s as h,Je as i,xs as j,Es as k,Io as l,to as m,Zt as n,Kt as o,Qt as p,j as q,ys as r,Fs as s,Cs as t,Ls as u,bs as v,Gt as w,Mt as x};
//# sourceMappingURL=cameraScanner-DCJA30E6.js.map
