import http from 'node:http';
const request=http.get({hostname:'127.0.0.1',port:Number(process.env.PORT||8787),path:'/_healthz',timeout:3000},res=>{res.resume();process.exitCode=res.statusCode===200?0:1});request.on('timeout',()=>request.destroy(Error('timeout')));request.on('error',()=>{process.exitCode=1});
