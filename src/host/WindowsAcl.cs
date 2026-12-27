using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Security.AccessControl;
using System.Security.Principal;
[assembly:System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.7.2")]

// One invocation for a set of HeTu-owned paths. No script engine, no persistent
// "already protected" flag. Recheck real ownership and permissions on each open.
static class WindowsAcl {
    static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
    static readonly HashSet<SecurityIdentifier> Trusted = new HashSet<SecurityIdentifier> {
        User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null)
    };
    static FileSystemSecurity Read(string path, bool directory) {
        FileAttributes attrs = File.GetAttributes(path);
        if ((attrs & FileAttributes.ReparsePoint) != 0 ||
            ((attrs & FileAttributes.Directory) != 0) != directory)
            throw new IOException("Unsafe path");
        FileSystemSecurity acl = directory ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
        if (!Trusted.Contains((SecurityIdentifier)acl.GetOwner(typeof(SecurityIdentifier))))
            throw new IOException("Unsafe owner");
        return acl;
    }
    static bool Secure(FileSystemSecurity acl, InheritanceFlags flags) {
        if (!acl.AreAccessRulesProtected) return false;
        bool full = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            if (rule.AccessControlType != AccessControlType.Allow || !Trusted.Contains((SecurityIdentifier)rule.IdentityReference))
                return false;
            if (rule.IdentityReference.Equals(User) && rule.FileSystemRights == FileSystemRights.FullControl &&
                rule.InheritanceFlags == flags && rule.PropagationFlags == PropagationFlags.None)
                full = true;
        }
        return full;
    }
    static void Check(string path, bool directory, bool checkOnly) {
        var acl = Read(path, directory);
        var flags = directory ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None;
        if (Secure(acl, flags)) return;
        if (checkOnly) throw new IOException("Unsafe parent directory");
        acl.SetAccessRuleProtection(true, false);
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
            acl.RemoveAccessRuleSpecific(rule);
        foreach (var id in Trusted)
            acl.AddAccessRule(new FileSystemAccessRule(id, FileSystemRights.FullControl, flags, PropagationFlags.None, AccessControlType.Allow));
        if (directory) Directory.SetAccessControl(path, (DirectorySecurity)acl);
        else File.SetAccessControl(path, (FileSecurity)acl);
        if (!Secure(Read(path, directory), flags)) throw new IOException("ACL verification failed");
    }
    // Validate only. Never change the ACL of an installation parent or an
    // existing application selected by the user.
    static void InstallAcl(string path, bool directory) {
        var acl = Read(path, directory);
        const FileSystemRights changes = FileSystemRights.Write | FileSystemRights.Delete |
            FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions |
            FileSystemRights.TakeOwnership;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            if (rule.AccessControlType == AccessControlType.Allow &&
                (rule.FileSystemRights & changes) != 0 &&
                !Trusted.Contains((SecurityIdentifier)rule.IdentityReference) &&
                !rule.IdentityReference.Equals(new SecurityIdentifier(WellKnownSidType.CreatorOwnerSid, null)))
                throw new IOException("Shared installation directory");
        }
    }
    static void InstallTarget(string input) {
        if (input.Length < 4 || input[1] != ':' || input[2] != '\\' || input.Substring(2).Contains(":"))
            throw new IOException("Local drive required");
        string target = Path.GetFullPath(input).TrimEnd('\\');
        var drive = new DriveInfo(Path.GetPathRoot(target));
        if (drive.DriveType != DriveType.Fixed || target.Length < 4) throw new IOException("Local drive required");
        DirectoryInfo parent = new DirectoryInfo(target).Parent;
        while (parent != null && !parent.Exists) parent = parent.Parent;
        if (parent == null) throw new IOException("Missing parent");
        for (var part = parent; part != null; part = part.Parent)
            if ((part.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Indirect parent");
        InstallAcl(parent.FullName, true);
        if (!Directory.Exists(target)) return;
        var dirs = new Stack<string>();
        dirs.Push(target);
        while (dirs.Count != 0) {
            string folder = dirs.Pop();
            InstallAcl(folder, true);
            foreach (var file in Directory.EnumerateFiles(folder)) InstallAcl(file, false);
            foreach (var child in Directory.EnumerateDirectories(folder)) dirs.Push(child);
        }
    }
    static int Main(string[] args) {
        try {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
            if (args.Length == 2 && args[0] == "--install") { InstallTarget(args[1]); return 0; }
            if (args.Length != 0) return 1;
            using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) {
                string line;
                while ((line = reader.ReadLine()) != null) {
                    try { Check(line.Substring(1), line[0] == 'D' || line[0] == 'V', line[0] == 'V'); }
                    catch (FileNotFoundException) { if (line[0] != 'W') throw; }
                }
            }
            return 0;
        } catch (Exception ex) { Console.Error.WriteLine("UNSAFE_FILE " + ex.GetType().Name); return 1; }
    }
}
