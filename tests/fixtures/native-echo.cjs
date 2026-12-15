const parts=[];
process.stdin.on('data',bytes=>parts.push(bytes));
process.stdin.on('end',()=>{
 process.stdout.write(Buffer.concat([Buffer.from(JSON.stringify(process.argv.slice(2))),Buffer.from([0]),...parts]));
 process.stderr.write('unicode diagnostic: 测试');
 process.exitCode=17;
});
