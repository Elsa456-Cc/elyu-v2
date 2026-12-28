import json,subprocess
from jsonschema import Draft202012Validator as Schema, FormatChecker
from pathlib import Path
def load(name):
 return json.loads(Path('docs/'+name+'.json').read_text())
spec=load('openapi')
doc=load('contracts.schema')
Schema.check_schema(doc)
assert spec['openapi']=='3.1.0' and spec['components']['schemas']==doc['$defs']
def walk(obj):
 if isinstance(obj,list):
  for x in obj:walk(x)
 if isinstance(obj,dict):
  if '$ref' in obj:
   ptr=spec
   for key in obj['$ref'][2:].split('/'):ptr=ptr[key]
  for x in obj.values():walk(x)
walk(spec)
for s in doc['$defs'].values():Schema.check_schema(s)
Schema(doc,format_checker=FormatChecker()).validate(json.loads(subprocess.check_output(['node','examples/archive.mjs'])))
for filename in ('contracts.schema.json','routes.md','openapi.json'):
 assert Path('docs/'+filename).is_file()
print('JSON Schema 2020-12 and archive example OK')
print(len(spec['paths']),'OpenAPI paths, internal references and',len(doc['$defs']),'schema components OK')
