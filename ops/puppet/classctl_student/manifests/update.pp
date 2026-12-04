define classctl_student::update (
  Pattern[/\A[0-9a-f]{40}\z/] $revision,
) {
  if $facts['classctl_student_initialized'] == true {
    $updater = '/opt/classctl/bin/update-student.py'
    $bundle = "/var/lib/classctl/${revision}.bundle"

    file { $updater:
      ensure => file,
      owner  => 'root',
      group  => 'root',
      mode   => '0644',
      source => 'puppet:///modules/classctl_student/update_student.py',
    }

    file { $bundle:
      ensure => file,
      owner  => 'root',
      group  => 'root',
      mode   => '0644',
      source => "puppet:///modules/classctl_student/releases/${revision}.bundle",
    }

    exec { 'classctl update student':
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
