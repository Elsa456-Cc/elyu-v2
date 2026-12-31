// Generic local startup categories only; never return exception text, paths or credentials.
export const START_REASONS=Object.freeze(['CONFIGURATION','PORT_UNAVAILABLE','STORAGE_OR_PERMISSION','DATA_LOCK_OR_UNAVAILABLE','UNKNOWN']);
export function startupReason(error){
 const code=error?.code, msg=error?.message;
 if(code==='EADDRINUSE'||code==='EADDRNOTAVAIL')return 'PORT_UNAVAILABLE';
 if(['EACCES','EPERM','ENOSPC','EROFS','ENOTDIR','EISDIR'].includes(code))return 'STORAGE_OR_PERMISSION';
 if(msg==='INSTANCE_LOCKED_OR_UNAVAILABLE'||msg==='LEGACY_LOCK_PRESENT: stop old server before migrating')return 'DATA_LOCK_OR_UNAVAILABLE';
 if(msg==='Set absolute DATA_DIR and valid PORT'||msg==='Use a private external directory (0700)'||
    msg==='WATCHDOG_FIXED_PORT_REQUIRED'||msg==='WATCHDOG_PORT_CHANGED'||msg==='WATCHDOG_MODE_INVALID')return 'CONFIGURATION';
 // All other startup exceptions are deliberately non-specific; do not parse arbitrary text.
 return 'UNKNOWN';
}
