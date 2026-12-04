define classctl_teacher::update (
  Pattern[/\A[0-9a-f]{40}\z/] $revision,
  String[1] $release_source = 'puppet:///modules/classctl_student/releases',
) {
  if $facts['classctl_teacher_initialized'] == true {
    $updater = '/opt/classctl/update-teacher.py'
    $bundle = "/var/lib/classctl/${revision}.bundle"

    file { $updater:
      ensure => file,
      owner  => 'root',
      group  => 'root',
      mode   => '0644',
      source => 'puppet:///modules/classctl_teacher/update_teacher.py',
    }

    file { $bundle:
      ensure => file,
      owner  => 'root',
      group  => 'root',
      mode   => '0644',
      source => "${release_source}/${revision}.bundle",
    }

    exec { 'classctl update teacher':
      provider  => posix,
      command   => ['/usr/bin/python3', $updater, $revision],
      unless    => "/usr/bin/python3 ${updater} ${revision} --current",
      path      => ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'],
      require   => [File[$updater], File[$bundle]],
      timeout   => 1800,
      logoutput => on_failure,
    }
  }
}
